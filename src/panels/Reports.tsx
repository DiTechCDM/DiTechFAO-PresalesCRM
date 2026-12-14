/* ════════════════════════════════════════════════════════════════
   Reports tab — served at /reports.
   React port of the handoff's reports.html + log_panel.js.
   Data: GET /api/reports (server/routes/reports.js, read-only).
   Work queue saves: POST /api/reports/actions (one transaction each).
   Self-contained: its own CSS (.rpt-*), no shared state besides the
   store's reloadData(), called once when leaving the tab after a save.
   ════════════════════════════════════════════════════════════════ */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useAppContext } from '../store';
import * as api from '../lib/api';
import { exportBandedXlsx, exportToCSV, XlsxSheet } from '../lib/xlsx';
import './Reports.css';

type Row = Record<string, any>;
type Mode = 'day' | 'week' | 'month' | 'custom';

/* ── dates ── */
const pad = (n: number) => String(n).padStart(2, '0');
const iso = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const parse = (s: string) => { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d); };
const todayIST = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Kolkata' });
const fmt = (s?: string, o: Intl.DateTimeFormatOptions = { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' }) =>
  s ? parse(s.slice(0, 10)).toLocaleDateString('en-GB', o) : '';
const short = (s?: string) => fmt(s, { weekday: 'short', day: 'numeric', month: 'short' });
function lastWorkingDay(today: string) {
  const d = parse(today); d.setDate(d.getDate() - 1);
  while (d.getDay() === 0 || d.getDay() === 6) d.setDate(d.getDate() - 1);
  return iso(d);
}
function workdays(from: string, n: number) { const d = parse(from); let k = 0; while (k < n) { d.setDate(d.getDate() + 1); if (d.getDay() % 6) k++; } return iso(d); }
function plusDays(from: string, n: number) { const d = parse(from); d.setDate(d.getDate() + n); return iso(d); }
function febAfter(from: string) { const d = parse(from); return d.getMonth() === 0 ? `${d.getFullYear()}-02-02` : `${d.getFullYear() + 1}-02-02`; }
function rangeFor(mode: Mode, anchor: string, from: string, to: string): [string, string] {
  if (mode === 'custom') return [from, to];
  const a = parse(anchor);
  if (mode === 'day') return [iso(a), iso(a)];
  if (mode === 'week') {
    const mon = new Date(a); mon.setDate(a.getDate() - ((a.getDay() + 6) % 7));
    const sun = new Date(mon); sun.setDate(mon.getDate() + 6);
    return [iso(mon), iso(sun)];
  }
  return [iso(new Date(a.getFullYear(), a.getMonth(), 1)), iso(new Date(a.getFullYear(), a.getMonth() + 1, 0))];
}

/* ── formatting ── */
const num = (v: any) => (v === null || v === undefined || v === '') ? '' : Number(v).toLocaleString('en-GB');
const pct = (v: any) => (v === null || v === undefined || !isFinite(v)) ? '–' : `${Math.round(v * 100)}%`;
function Delta({ cur, prev }: { cur: number; prev: number }) {
  if (!prev && !cur) return <span>no change</span>;
  if (!prev) return <span className="rpt-up">new</span>;
  const d = (cur - prev) / prev;
  return <><span className={d >= 0 ? 'rpt-up' : 'rpt-dn'}>{d >= 0 ? '▲' : '▼'} {Math.abs(Math.round(d * 100))}%</span> vs previous</>;
}
const prioPill = (p: string) => <span className={`rpt-pill ${(p || '').slice(0, 2)}`}>{p}</span>;
const statusPill = (s: string) => <span className={`rpt-pill ${s === 'Won' ? 'won' : s.startsWith('Stalled') ? 'stall' : 'prog'}`}>{s}</span>;
const rowKey = (r: Row) => `${r.firm_id || r.firm}|${r.call_date}`;
const PRIOS = ['P1 Hot', 'P2 Warm', 'P3 Follow up', 'P4 Nurture'];
const OC_NAME: Record<string, string> = { mtg: 'Meeting set', cb: 'Callback', in: 'Interested', na: 'No answer', gk: 'Gatekeeper', ni: 'Not interested', vm: 'Voicemail', em: 'Email', dm: 'Decision maker' };

/* ── column definitions (screen, CSV and Excel) ── */
interface Col { k: string; l: string; n?: boolean; w?: boolean; r?: (row: Row) => React.ReactNode; x?: (row: Row) => unknown }
const COLS: Record<string, Col[]> = {
  daily: [
    { k: 'call_date', l: 'Day', r: r => r.__total ? 'Total' : short(r.call_date), x: r => r.__total ? 'Total' : r.call_date },
    { k: 'rep', l: 'Rep' },
    { k: 'calls', l: 'Calls', n: true }, { k: 'firms', l: 'Firms', n: true }, { k: 'new_firms', l: 'New firms', n: true },
    { k: 'logged_as_dm', l: 'Logged as DM', n: true }, { k: 'real_dm_talks', l: 'Real DM talks', n: true },
    { k: 'gatekeeper', l: 'Gatekeeper', n: true }, { k: 'voicemail_no_answer', l: 'Voicemail / no answer', n: true },
    { k: 'meetings', l: 'Meetings', n: true }, { k: 'emails', l: 'Emails', n: true }, { k: 'linkedin', l: 'LinkedIn', n: true },
    { k: 'first_call_uk', l: 'First call (UK)' }, { k: 'last_call_uk', l: 'Last call (UK)' },
  ],
  responses: [
    { k: 'response_type', l: 'What they said' },
    { k: 'calls', l: 'Calls', n: true },
    { k: 'share', l: 'Share', r: r => <><span className="rpt-bar" style={{ width: Math.round(r.share * 120) }} />{pct(r.share)}</> },
    { k: 'previous_share', l: 'Share before', n: true, r: r => pct(r.previous_share) },
    { k: 'how_to_handle', l: 'How to handle it', w: true },
  ],
  hours: [
    { k: 'uk_hour', l: 'UK hour' }, { k: 'calls', l: 'Calls', n: true },
    { k: 'logged_as_dm', l: 'Logged as DM', n: true },
    { k: 'dm_rate', l: 'DM rate', r: r => <><span className="rpt-bar" style={{ width: Math.round(r.dm_rate * 160) }} />{pct(r.dm_rate)}</> },
    { k: 'real_dm_rate', l: 'Real DM rate', n: true, r: r => pct(r.real_dm_rate) },
    { k: 'gatekeeper', l: 'Gatekeeper', n: true },
  ],
  overcalled: [
    { k: 'firm', l: 'Firm' }, { k: 'stage', l: 'Stage' },
    { k: 'calls_in_period', l: 'Calls this period', n: true }, { k: 'real_dm_talks', l: 'Real DM talks', n: true },
    { k: 'attempts_ever', l: 'Attempts ever', n: true }, { k: 'last_call_on', l: 'Last call', r: r => short(r.last_call_on) },
    { k: 'advice', l: 'Advice', w: true },
  ],
  meetings: [
    { k: 'status', l: 'Status', r: r => statusPill(r.status) },
    { k: 'firm', l: 'Firm' }, { k: 'contact', l: 'Contact' }, { k: 'rep', l: 'Rep' },
    { k: 'booked_on', l: 'Booked on', r: r => fmt(r.booked_on, { day: 'numeric', month: 'short' }) },
    { k: 'meeting_on', l: 'Meeting on', r: r => fmt(r.meeting_on, { day: 'numeric', month: 'short' }) },
    { k: 'stage_now', l: 'Stage now' },
    { k: 'last_contact_on', l: 'Last contact', r: r => fmt(r.last_contact_on, { day: 'numeric', month: 'short' }) },
    { k: 'days_since_contact', l: 'Days since contact', n: true },
    { k: 'notes', l: 'Note when booked', w: true },
  ],
  nurture: [
    { k: 'call_again_on', l: 'Call again on', r: r => fmt(r.call_again_on) },
    { k: 'firm', l: 'Firm' }, { k: 'contact', l: 'Contact' },
    { k: 'what_they_said', l: 'What they said', w: true },
    { k: 'said_on', l: 'Said on', r: r => fmt(r.said_on, { day: 'numeric', month: 'short' }) },
    { k: 'stage', l: 'Stage' }, { k: 'rep', l: 'Rep' },
  ],
  pipeline: [
    { k: 'owner', l: 'Owner' }, { k: 'owner_status', l: 'Owner status' }, { k: 'firms', l: 'Firms', n: true },
    { k: 'lead_firms', l: 'Lead', n: true }, { k: 'suspect', l: 'Suspect', n: true }, { k: 'proposal', l: 'Proposal', n: true },
    { k: 'won', l: 'Win', n: true }, { k: 'lost', l: 'Lost', n: true }, { k: 'no_stage', l: 'No stage', n: true },
    { k: 'open_with_next_step', l: 'Suspect/Proposal with next date', n: true },
    { k: 'open_cold_60_days', l: 'Suspect/Proposal cold 60+ days', n: true },
    { k: 'starred', l: 'Starred', n: true }, { k: 'won_value_gbp', l: 'Won value £', n: true },
  ],
};
const ACTION_COLS: Col[] = [
  { k: 'priority', l: 'Priority', r: r => prioPill(r.priority) },
  { k: 'firm', l: 'Firm', r: r => <><b>{r.firm}</b><div className="sub">{num(r.attempts_to_date)} call{r.attempts_to_date === 1 ? '' : 's'} in history · {r.stage || 'No stage'}</div></> },
  { k: 'contact', l: 'Contact' },
  { k: 'notes_today', l: 'Call notes (UK time)', w: true },
  { k: 'next_action', l: 'Next action', w: true },
  { k: 'next_step_on', l: 'Next step on', r: r => short(r.next_step_on) },
  { k: 'warmth', l: 'Warmth (1-5)', n: true },
  { k: 'last_response', l: 'What they said' },
  { k: 'spoke_to_dm', l: 'Spoke to DM', r: r => <span className={`rpt-pill ${r.spoke_to_dm === 'Yes' ? 'dm' : 'gk'}`}>{r.spoke_to_dm === 'Yes' ? 'Decision maker' : 'Not the DM'}</span> },
  { k: 'calls_today', l: 'Calls that day', n: true },
  { k: 'calls_last_7d', l: 'Calls in last 7 days', n: true },
  { k: 'stage', l: 'Stage' }, { k: 'city', l: 'City' }, { k: 'rep', l: 'Rep' },
  { k: 'call_date', l: 'Call date', r: r => short(r.call_date) },
];

const cellValue = (r: Row, c: Col) => c.x ? c.x(r) : r[c.k];
const byLabel = (rows: Row[], cols: Col[]) => rows.map(r => Object.fromEntries(cols.map(c => [c.l, cellValue(r, c) ?? ''])));

function Table({ rows, cols, empty, lead }: { rows: Row[]; cols: Col[]; empty?: string; lead?: Col }) {
  if (!rows.length) return <div className="rpt-empty">{empty || 'Nothing in this period.'}</div>;
  const all = lead ? [lead, ...cols] : cols;
  return (
    <table>
      <thead><tr>{all.map(c => <th key={c.k} className={c.n ? 'n' : ''}>{c.l}</th>)}</tr></thead>
      <tbody>
        {rows.map((r, i) => (
          <tr key={i} className={r.__total ? 't' : ''}>
            {all.map(c => (
              <td key={c.k} className={`${c.n ? 'n' : ''} ${c.w ? 'w' : ''}`}>
                {c.r ? c.r(r) : (c.n ? num(r[c.k]) : r[c.k])}
              </td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/* ════════════════════════ Log panel (work queue) ════════════════════════ */

const LP_OUTCOMES: [string, string, string][] = [
  ['dm', 'Decision maker', 'dm'], ['gk', 'Gatekeeper', 'gatekeeper'], ['vm', 'Voicemail', 'voicemail'],
  ['na', 'No answer', 'nobody'], ['mtg', 'Meeting set', 'dm'], ['ni', 'Not interested', 'dm'],
];
const SPOKE: [string, string][] = [['dm', 'Decision maker'], ['gatekeeper', 'Gatekeeper'], ['colleague', 'Colleague'], ['voicemail', 'Voicemail'], ['nobody', 'Nobody']];
const RESPONSES = ['Meeting or interest', 'Asked for email', 'Call back at a time', 'DM unavailable or busy', 'Busy season - call Jan or Feb',
  'Not looking', 'Already has team or provider', 'Bad or no number', 'Discussing internally', 'Other'];
const STAGES = ['Lead', 'Suspect', 'Proposal', 'Win', 'Lost'];
type LpMode = 'call' | 'email' | 'linkedin' | 'snooze' | 'stage';
const LP_TABS: [LpMode, string][] = [['call', 'Call'], ['email', 'Email sent'], ['linkedin', 'LinkedIn sent'], ['snooze', 'Not now'], ['stage', 'Change stage']];
const firstName = (s: string) => (s || '').split(' ')[0] || 'them';
interface Next { date: string; time_uk: string; title: string }

/** Suggested next step for an outcome and response, as the report rules give it. */
function suggest(today: string, outcome: string, response: string, contact: string): Next | null {
  const who = firstName(contact);
  if (outcome === 'mtg') return null;
  if (outcome === 'ni' || response === 'Not looking') return { date: plusDays(today, 90), time_uk: '10:00', title: `Check back with ${who}` };
  if (response === 'Busy season - call Jan or Feb') return { date: febAfter(today), time_uk: '10:00', title: `Call ${who} after the deadline` };
  if (response === 'Already has team or provider') return { date: plusDays(today, 30), time_uk: '10:00', title: `Offer peak-season backup to ${who}` };
  if (response === 'Asked for email' || response === 'Discussing internally') return { date: workdays(today, 2), time_uk: '10:00', title: `Call ${who} about the email` };
  if (outcome === 'vm' || outcome === 'na') return { date: workdays(today, 2), time_uk: '09:30', title: `Try ${who} again` };
  if (response === 'Call back at a time') return { date: workdays(today, 1), time_uk: '14:00', title: `Call back ${who}` };
  return { date: workdays(today, 1), time_uk: '10:00', title: `Call ${who} again` };
}

function LogPanel({ row, today, callFields, onClose, onSaved }: {
  row: Row; today: string; callFields: boolean;
  onClose: () => void; onSaved: (row: Row, action: string, andNext: boolean) => void;
}) {
  const [mode, setMode] = useState<LpMode>('call');
  const [outcome, setOutcome] = useState('');
  const [spoke, setSpoke] = useState('');
  const [resp, setResp] = useState<string>(RESPONSES.includes(row.last_response) ? row.last_response : '');
  const [contact, setContact] = useState<string>(row.contact || '');
  const [note, setNote] = useState('');
  const [mDate, setMDate] = useState(workdays(today, 2));
  const [mTime, setMTime] = useState('11:00');
  const [next, setNext] = useState<Next>({ date: '', time_uk: '', title: '' });
  const [remind, setRemind] = useState(true);
  const [stage, setStage] = useState('');
  const [stageOnly, setStageOnly] = useState<string>(STAGES.includes(row.stage) ? row.stage : 'Lead');
  const [err, setErr] = useState('');
  const [saving, setSaving] = useState(false);
  const [pre, setPre] = useState<any>(null);
  const firstBtn = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    firstBtn.current?.focus();
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    document.addEventListener('keydown', onKey);
    api.reports.action({ action: 'precheck', firm_id: row.firm_id, rep_id: row.rep_id }).then(setPre).catch(() => { /* the save still works without it */ });
    return () => document.removeEventListener('keydown', onKey);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const applyNext = (s: Next | null) => setNext(s || { date: '', time_uk: '', title: '' });
  const pickOutcome = (v: string) => {
    setOutcome(v);
    setSpoke(LP_OUTCOMES.find(x => x[0] === v)![2]);
    let r = resp;
    if (v === 'mtg') r = 'Meeting or interest';
    if (v === 'ni') r = 'Not looking';
    if (v === 'gk' && !r) r = 'DM unavailable or busy';
    setResp(r);
    applyNext(suggest(today, v, r, contact));
    if (v === 'mtg') setStage(['', 'Lead'].includes(row.stage || '') ? 'Suspect' : '');
  };
  const changeResp = (r: string) => { setResp(r); if (outcome) applyNext(suggest(today, outcome, r, contact)); };
  const changeMode = (m: LpMode) => {
    setMode(m);
    if (m === 'email' || m === 'linkedin') applyNext({ date: workdays(today, 2), time_uk: '10:00', title: `Call ${firstName(contact)} about the ${m === 'email' ? 'email' : 'message'}` });
    if (m === 'snooze') applyNext({ date: plusDays(today, 14), time_uk: '10:00', title: `Come back to ${row.firm}` });
    if (m === 'call') applyNext(outcome ? suggest(today, outcome, resp, contact) : null);
  };

  function payload(): Record<string, unknown> {
    const nx = mode !== 'stage' && next.date ? { date: next.date, time_uk: next.time_uk || '10:00', title: next.title || 'Follow up' } : undefined;
    const base = { firm_id: row.firm_id, rep_id: row.rep_id || undefined };
    const text = note.trim();
    if (mode === 'call') {
      if (!outcome) throw new Error('Pick the outcome of the call.');
      if (!text) throw new Error('Add a note: every call needs one.');
      return { action: 'log_call', ...base, outcome, spoke_to: callFields ? spoke || undefined : undefined,
        response_code: callFields ? resp || undefined : undefined, notes: text,
        contact_name: contact.trim() || undefined, new_stage: stage || undefined,
        meeting: outcome === 'mtg' ? { date: mDate, time_uk: mTime || '11:00' } : undefined,
        next: remind ? nx : undefined, close_open_reminders: remind };
    }
    if (mode === 'email' || mode === 'linkedin') {
      if (!text) throw new Error('Add a note about what was sent.');
      return { action: 'log_message', ...base, channel: mode, notes: text, contact_name: contact.trim() || undefined, next: remind ? nx : undefined, close_open_reminders: remind };
    }
    if (mode === 'snooze') {
      if (!nx) throw new Error('Pick the date to come back to this firm.');
      return { action: 'snooze', ...base, next: { ...nx, notes: text || undefined } };
    }
    return { action: 'change_stage', ...base, new_stage: stageOnly, note: text || undefined };
  }

  async function save(andNext: boolean) {
    setErr('');
    let p: Record<string, unknown>;
    try { p = payload(); } catch (e: any) { setErr(e.message); return; }
    setSaving(true);
    try {
      await api.reports.action(p);
      onSaved(row, String(p.action), andNext);
    } catch (e: any) {
      setErr(e.message || 'Nothing was saved. Please try again.');
      setSaving(false);
    }
  }

  const showNext = mode !== 'stage';
  return (
    <div className="rpt-lp-back" role="dialog" aria-modal="true" aria-label={`Log activity for ${row.firm}`} onClick={e => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="rpt-lp">
        <h3>{row.firm}</h3>
        <div className="meta">{[row.contact, row.stage || 'No stage', `${row.attempts_to_date ?? '?'} attempt${row.attempts_to_date === 1 ? '' : 's'}`, `${row.calls_last_7d ?? 0} call${row.calls_last_7d === 1 ? '' : 's'} in 7 days`].filter(Boolean).join(' · ')}</div>
        <div className="note">{row.notes_today ? `Last call: ${row.notes_today}` : 'No earlier note.'}</div>
        {pre?.warning && <div className="warn">{pre.warning}</div>}
        {pre?.rep && <div className="meta">Logging as <b>{pre.rep.name}</b></div>}
        {pre?.open_reminders?.length > 0 && (
          <div className="meta" style={{ marginTop: 4 }}>Open reminders: {pre.open_reminders.map((r: any) => `${r.title} (${fmt(r.due_date, { day: 'numeric', month: 'short' })})`).join('; ')}</div>
        )}

        <div className="tabs" role="group" aria-label="What happened">
          {LP_TABS.map(([v, l]) => <button key={v} type="button" className={`dr-btn ${mode === v ? 'on' : ''}`} aria-pressed={mode === v} onClick={() => changeMode(v)}>{l}</button>)}
        </div>

        {mode === 'call' && (
          <>
            <div className="outs">
              {LP_OUTCOMES.map(([v, l], i) => (
                <button key={v} ref={i === 0 ? firstBtn : undefined} type="button" aria-pressed={outcome === v} onClick={() => pickOutcome(v)}>{l}</button>
              ))}
            </div>
            {callFields && (
              <div className="fg"><label htmlFor="rpt-spoke">Spoke to</label>
                <select id="rpt-spoke" value={spoke} onChange={e => setSpoke(e.target.value)}>
                  <option value="">Choose…</option>{SPOKE.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
                </select>
              </div>
            )}
            <div className="fg"><label htmlFor="rpt-resp">What they said</label>
              <select id="rpt-resp" value={resp} onChange={e => changeResp(e.target.value)}>
                <option value="">Choose…</option>{RESPONSES.map(r => <option key={r} value={r}>{r}</option>)}
              </select>
              {!callFields && <span className="rpt-faint">Sets the suggested next step.</span>}
            </div>
            {outcome === 'mtg' && (
              <div className="fg"><label>Meeting date and UK time</label>
                <div className="row2"><input type="date" value={mDate} min={today} onChange={e => setMDate(e.target.value)} /><input type="time" value={mTime} onChange={e => setMTime(e.target.value)} /></div>
              </div>
            )}
          </>
        )}

        {mode !== 'stage' && (
          <div className="fg"><label htmlFor="rpt-contact">Contact</label><input id="rpt-contact" value={contact} onChange={e => setContact(e.target.value)} /></div>
        )}
        {mode === 'stage' && (
          <div className="fg"><label htmlFor="rpt-stage2">New stage</label>
            <select id="rpt-stage2" value={stageOnly} onChange={e => setStageOnly(e.target.value)}>{STAGES.map(s => <option key={s}>{s}</option>)}</select>
          </div>
        )}
        <div className="fg"><label htmlFor="rpt-note">{mode === 'call' || mode === 'email' || mode === 'linkedin' ? 'Note (required)' : 'Note (optional)'}</label>
          <textarea id="rpt-note" value={note} onChange={e => setNote(e.target.value)}
            placeholder={mode === 'email' ? 'What the email offered' : mode === 'linkedin' ? 'What the message said' : mode === 'snooze' ? 'Why not now' : mode === 'stage' ? 'Why the stage changed' : 'What was said, in a sentence or two'} />
        </div>

        {showNext && (
          <>
            <div className="fg"><label>Next step: date and UK time</label>
              <div className="row2">
                <input type="date" min={today} value={next.date} onChange={e => setNext({ ...next, date: e.target.value })} />
                <input type="time" value={next.time_uk} onChange={e => setNext({ ...next, time_uk: e.target.value })} />
              </div>
            </div>
            <div className="fg"><label htmlFor="rpt-ntitle">Reminder title</label><input id="rpt-ntitle" value={next.title} onChange={e => setNext({ ...next, title: e.target.value })} /></div>
            {mode !== 'snooze' && (
              <label className="chk"><input type="checkbox" checked={remind} onChange={e => setRemind(e.target.checked)} /> Close open reminders for this firm and set this one</label>
            )}
          </>
        )}
        {mode === 'call' && (
          <div className="fg"><label htmlFor="rpt-stage">Stage</label>
            <select id="rpt-stage" value={stage} onChange={e => setStage(e.target.value)}>
              <option value="">Keep as {row.stage || 'no stage'}</option>{STAGES.map(s => <option key={s}>{s}</option>)}
            </select>
          </div>
        )}

        {err && <div className="err" role="alert">{err}</div>}
        <div className="foot">
          <button type="button" className="btn primary" disabled={saving} onClick={() => save(true)}>Save &amp; next firm</button>
          <button type="button" className="btn" disabled={saving} onClick={() => save(false)}>Save</button>
          <button type="button" className="btn" onClick={onClose}>Cancel</button>
        </div>
      </div>
    </div>
  );
}

/* ════════════════════════════ the tab ════════════════════════════ */

const SAVED_LABEL: Record<string, string> = { log_call: 'Call logged', log_message: 'Message logged', snooze: 'Snoozed', change_stage: 'Stage changed' };

export default function Reports() {
  const { hasPerm, showToast, reloadData } = useAppContext();
  const viewAll = hasPerm('viewAll');
  const canExport = hasPerm('export');
  const canLog = hasPerm('logCall');
  const today = useMemo(todayIST, []);

  const [mode, setMode] = useState<Mode>('day');
  const [anchor, setAnchor] = useState(() => lastWorkingDay(today));
  const [cFrom, setCFrom] = useState(() => lastWorkingDay(today));
  const [cTo, setCTo] = useState(() => lastWorkingDay(today));
  const [rep, setRep] = useState<string | null>(viewAll ? null : '');   // null = not chosen yet
  const [reps, setReps] = useState<Row[]>([]);
  const [data, setData] = useState<any>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [prio, setPrio] = useState<Set<string>>(() => new Set(PRIOS));
  const [search, setSearch] = useState('');
  const [done, setDone] = useState<Map<string, string>>(() => new Map());
  const [logRow, setLogRow] = useState<Row | null>(null);
  const saved = useRef(0);

  const [from, to] = rangeFor(mode, anchor, cFrom, cTo);

  // Reps for the picker. With exactly one active rep, start on that rep.
  useEffect(() => {
    if (!viewAll) return;
    api.reports.reps().then(rs => {
      setReps(rs);
      const active = rs.filter((r: Row) => r.status === 'Active');
      setRep(active.length === 1 ? active[0].id : '');
    }).catch(() => setRep(''));
  }, [viewAll]);

  const load = useCallback(async () => {
    if (rep === null || !from || !to) return;
    setLoading(true); setError('');
    try {
      setData(await api.reports.get({ from, to, rep }));
    } catch (e: any) {
      setError(e.message || 'The report could not be loaded.');
    } finally {
      setLoading(false);
    }
  }, [from, to, rep]);
  useEffect(() => { load(); }, [load]);

  // Leaving the tab after saving: refresh the rest of the CRM once.
  useEffect(() => () => { if (saved.current > 0) reloadData().catch(() => {}); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const actionRows = useMemo(() => {
    if (!data) return [] as Row[];
    let rows: Row[] = data.actions;
    if (mode !== 'day') {               // week / month / custom: latest row per firm
      const seen = new Set<string>();
      rows = rows.filter(r => { const k = r.firm_id || r.firm; if (seen.has(k)) return false; seen.add(k); return true; });
    }
    const qq = search.trim().toLowerCase();
    return rows.filter(r => prio.has(r.priority) && (!qq || `${r.firm} ${r.contact} ${r.notes_today}`.toLowerCase().includes(qq)));
  }, [data, mode, prio, search]);

  const dailyRows = useMemo(() => {
    if (!data) return [] as Row[];
    const rows: Row[] = data.daily.slice();
    if (rows.length > 1) {
      const tot: Row = { __total: true, rep: '' };
      ['calls', 'new_firms', 'logged_as_dm', 'real_dm_talks', 'gatekeeper', 'voicemail_no_answer', 'meetings', 'emails', 'linkedin']
        .forEach(k => { tot[k] = rows.reduce((a, r) => a + (Number(r[k]) || 0), 0); });
      tot.firms = data.summary.current.firms_touched;   // unique firms, not a sum of days
      rows.push(tot);
    }
    return rows;
  }, [data]);

  const repName = rep ? (reps.find(r => r.id === rep)?.name || data?.user?.name || '') : (viewAll ? 'All reps' : '');
  const periodLabel = `${from === to ? fmt(from) : `${fmt(from)} – ${fmt(to)}`}${repName ? ` · ${repName}` : ''} · compared with the same number of days before`;

  const onSaved = (row: Row, action: string, andNext: boolean) => {
    saved.current++;
    const nextDone = new Map(done).set(rowKey(row), SAVED_LABEL[action] || 'Saved');
    setDone(nextDone);
    showToast(`${SAVED_LABEL[action] || 'Saved'} — ${row.firm}`, 'ok');
    const nxt = andNext ? actionRows.find(x => x.firm_id && !nextDone.has(rowKey(x))) : null;
    setLogRow(nxt || null);
  };

  const fileBase = `DiTechFAO_Reports_${from}${from === to ? '' : `_to_${to}`}`;
  const csv = (name: string, rows: Row[], cols: Col[]) => exportToCSV(cols.map(c => c.l), byLabel(rows, cols), `${fileBase}_${name}.csv`);
  const sectionRows = (name: string): Row[] => name === 'actions' ? actionRows : name === 'daily' ? dailyRows : (data?.[name] || []);

  function exportExcel() {
    if (!data) return;
    const c = data.summary.current, p = data.summary.previous, t = data.summary.targets;
    const summary: XlsxSheet = {
      name: 'Summary', headerColor: '282780',
      headers: ['Measure', 'This period', 'Previous period', 'Target'],
      rows: [
        ['Period', `${from} to ${to}`, '', ''], ['Rep', repName || 'All reps', '', ''],
        ['Calls', c.calls, p.calls, t.calls], ['Real DM talks', c.real_dm_talks, p.real_dm_talks, ''], ['Logged as DM', c.logged_as_dm, p.logged_as_dm, ''],
        ['Gatekeeper', c.gatekeeper, p.gatekeeper, ''], ['Meetings booked', c.meetings_booked, p.meetings_booked, t.meetings],
        ['Emails logged', c.emails_logged, p.emails_logged, ''], ['LinkedIn logged', c.linkedin_logged, p.linkedin_logged, t.linkedin],
        ['New firms tried', c.new_firms_tried, p.new_firms_tried, ''], ['Firms touched', c.firms_touched, p.firms_touched, ''],
        ['Working days', c.days_worked, p.days_worked, t.working_days], ['Meetings month to date', data.summary.meetings_month_to_date, '', t.meetings_month],
      ].map(([a, b, cc, d]) => ({ Measure: a, 'This period': b, 'Previous period': cc, Target: d })),
    };
    const sheet = (name: string, rows: Row[], cols: Col[]): XlsxSheet => ({ name, headerColor: '282780', headers: cols.map(x => x.l), rows: byLabel(rows, cols) });
    exportBandedXlsx([
      summary,
      sheet('Action list', actionRows, ACTION_COLS),
      sheet('Day by day', dailyRows, COLS.daily),
      sheet('What prospects said', data.responses, COLS.responses),
      sheet('Best time UK', data.hours, COLS.hours),
      sheet('Called too often', data.overcalled, COLS.overcalled),
      sheet('Meetings', data.meetings, COLS.meetings),
      sheet('Call after deadline', data.nurture, COLS.nurture),
      sheet('Pipeline', data.pipeline, COLS.pipeline),
    ], `${fileBase}.xlsx`);
  }

  function print() {
    document.body.classList.add('rpt-printing');
    const off = () => { document.body.classList.remove('rpt-printing'); window.removeEventListener('afterprint', off); };
    window.addEventListener('afterprint', off);
    window.print();
  }

  const csvBtn = (name: string, cols: Col[]) => canExport && data
    ? <button className="btn sm rpt-noprint" onClick={() => csv(name, sectionRows(name), cols)}>↓ CSV</button> : null;

  const logCol: Col = {
    k: '__log', l: 'Action',
    r: r => done.has(rowKey(r))
      ? <span className="rpt-pill won">{done.get(rowKey(r))}</span>
      : (r.firm_id && canLog ? <button className="btn xs primary" onClick={() => setLogRow(r)}>Log</button> : null),
  };

  const s = data?.summary;
  const kpi = (label: string, value: React.ReactNode, sub: React.ReactNode, meter?: number) => (
    <div className="rpt-kpi" key={label}>
      <div className="l">{label}</div>
      <div className="v">{value}</div>
      {meter !== undefined && <div className="rpt-meter"><i style={{ width: `${Math.min(100, Math.round(meter * 100))}%` }} /></div>}
      <div className="s">{sub}</div>
    </div>
  );

  return (
    <div className="rpt-page">
      <div className="rpt-hd">
        <div>
          <div className="rpt-title">Reports</div>
          <div className="rpt-sub">Calls against target, what prospects said, and the next step for every firm called. Log the next call straight from the action list.</div>
        </div>
      </div>

      <div className="rpt-card">
        <div className="rpt-ctl rpt-noprint">
          <div className="rpt-seg" role="group" aria-label="Period">
            {(['day', 'week', 'month', 'custom'] as Mode[]).map(m => (
              <button key={m} className={`dr-btn ${mode === m ? 'on' : ''}`} aria-pressed={mode === m} onClick={() => setMode(m)}>
                {m === 'day' ? 'Day' : m === 'week' ? 'Week' : m === 'month' ? 'Month' : 'Custom'}
              </button>
            ))}
          </div>
          {mode !== 'custom'
            ? <input type="date" aria-label="Date" value={anchor} onChange={e => e.target.value && setAnchor(e.target.value)} />
            : <><input type="date" aria-label="From" value={cFrom} onChange={e => e.target.value && setCFrom(e.target.value)} /> to <input type="date" aria-label="To" value={cTo} onChange={e => e.target.value && setCTo(e.target.value)} /></>}
          {viewAll && (
            <select aria-label="Rep" value={rep ?? ''} onChange={e => setRep(e.target.value)}>
              <option value="">All reps</option>
              {reps.map(r => <option key={r.id} value={r.id}>{r.name}{r.status === 'Inactive' ? ' (inactive)' : ''}</option>)}
            </select>
          )}
          <button className="btn sm" onClick={load} disabled={loading}>{loading ? 'Loading…' : '↻ Reload'}</button>
          <span className="rpt-sp" />
          {canExport && <button className="btn" onClick={exportExcel} disabled={!data}>↓ Export to Excel</button>}
          <button className="btn" onClick={print} disabled={!data}>Print / PDF</button>
        </div>
        <div className="rpt-period">{periodLabel}</div>
      </div>

      {error && <div className="rpt-card rpt-msg err">{error}</div>}
      {!data && !error && <div className="rpt-card rpt-msg">Loading…</div>}

      {data && s && (
        <>
          <div className="rpt-kpis">
            {kpi('Calls', num(s.current.calls), <>{pct(s.targets.calls ? s.current.calls / s.targets.calls : NaN)} of {num(s.targets.calls)} target · <Delta cur={s.current.calls} prev={s.previous.calls} /></>, s.targets.calls ? s.current.calls / s.targets.calls : 0)}
            {kpi('Real DM talks', num(s.current.real_dm_talks), <>{num(s.current.logged_as_dm)} logged as DM · <Delta cur={s.current.real_dm_talks} prev={s.previous.real_dm_talks} /></>)}
            {kpi('Meetings booked', num(s.current.meetings_booked), <>Month to date {num(s.meetings_month_to_date)} of {num(s.targets.meetings_month)} · <Delta cur={s.current.meetings_booked} prev={s.previous.meetings_booked} /></>, s.targets.meetings_month ? s.meetings_month_to_date / s.targets.meetings_month : 0)}
            {kpi('Emails logged', num(s.current.emails_logged), <Delta cur={s.current.emails_logged} prev={s.previous.emails_logged} />)}
            {kpi('LinkedIn logged', num(s.current.linkedin_logged), <>{pct(s.targets.linkedin ? s.current.linkedin_logged / s.targets.linkedin : NaN)} of {num(s.targets.linkedin)} target</>, s.targets.linkedin ? s.current.linkedin_logged / s.targets.linkedin : 0)}
            {kpi('New firms tried', num(s.current.new_firms_tried), <Delta cur={s.current.new_firms_tried} prev={s.previous.new_firms_tried} />)}
            {kpi('Firms touched', num(s.current.firms_touched), s.firms_called_not_owned !== null ? `${num(s.firms_called_not_owned)} not assigned to this rep in the CRM` : <Delta cur={s.current.firms_touched} prev={s.previous.firms_touched} />)}
            {kpi('Gatekeeper share', pct(s.current.calls ? s.current.gatekeeper / s.current.calls : NaN), `${num(s.current.gatekeeper)} of ${num(s.current.calls)} calls`)}
          </div>

          <section className="rpt-card rpt-sec">
            <div className="rpt-sec-hd">
              <h2>Action list and work queue</h2><span className="rpt-sp" />{csvBtn('actions', ACTION_COLS)}
              <span className="d">
                {mode === 'day'
                  ? `${actionRows.length} firms called, with the next step. ${actionRows.filter(r => done.has(rowKey(r))).length} done.${canLog ? ' Press Log to record the next call without leaving this page.' : ''}`
                  : `${actionRows.length} firms, latest call for each, with the next step. ${actionRows.filter(r => done.has(rowKey(r))).length} done.`}
              </span>
            </div>
            <div className="rpt-chips rpt-noprint">
              {PRIOS.map(p => (
                <button key={p} className="rpt-chip" aria-pressed={prio.has(p)}
                  onClick={() => { const n = new Set(prio); n.has(p) ? n.delete(p) : n.add(p); setPrio(n); }}>{prioPill(p)}</button>
              ))}
              <input className="rpt-search" type="search" placeholder="Search firm, contact or note" aria-label="Search" value={search} onChange={e => setSearch(e.target.value)} />
            </div>
            <div className="rpt-tbl"><Table rows={actionRows} cols={ACTION_COLS} lead={logCol} empty="No firm matches this period or filter." /></div>
          </section>

          <section className="rpt-card rpt-sec">
            <div className="rpt-sec-hd"><h2>Day by day</h2><span className="rpt-sp" />{csvBtn('daily', COLS.daily)}<span className="d">Each working day against the daily targets. Call times are UK time.</span></div>
            <div className="rpt-tbl short"><Table rows={dailyRows} cols={COLS.daily} /></div>
          </section>
          <section className="rpt-card rpt-sec">
            <div className="rpt-sec-hd"><h2>What prospects said</h2><span className="rpt-sp" />{csvBtn('responses', COLS.responses)}<span className="d">Every call note sorted into a response type, compared with the period before.</span></div>
            <div className="rpt-tbl short"><Table rows={data.responses} cols={COLS.responses} /></div>
          </section>
          <section className="rpt-card rpt-sec">
            <div className="rpt-sec-hd"><h2>Best time to call, UK time</h2><span className="rpt-sp" />{csvBtn('hours', COLS.hours)}<span className="d">Share of calls logged as reaching the decision maker, by the hour they were logged.</span></div>
            <div className="rpt-tbl short"><Table rows={data.hours} cols={COLS.hours} /></div>
          </section>
          <section className="rpt-card rpt-sec">
            <div className="rpt-sec-hd"><h2>Called too often</h2><span className="rpt-sp" />{csvBtn('overcalled', COLS.overcalled)}<span className="d">3+ calls in a day, 4+ in a week, 8+ in a longer period.</span></div>
            <div className="rpt-tbl short"><Table rows={data.overcalled} cols={COLS.overcalled} empty="No firm was called too often in this period." /></div>
          </section>
          <section className="rpt-card rpt-sec">
            <div className="rpt-sec-hd"><h2>Meetings this financial year</h2><span className="rpt-sp" />{csvBtn('meetings', COLS.meetings)}<span className="d">Every meeting booked since 1 April, with the firm's stage today.</span></div>
            <div className="rpt-tbl"><Table rows={data.meetings} cols={COLS.meetings} empty="No meetings booked this financial year." /></div>
          </section>
          <section className="rpt-card rpt-sec">
            <div className="rpt-sec-hd"><h2>Call again after the deadline</h2><span className="rpt-sp" />{csvBtn('nurture', COLS.nurture)}<span className="d">Firms whose last call said to call in January, February or after the 31 January deadline, with a date to call.</span></div>
            <div className="rpt-tbl"><Table rows={data.nurture} cols={COLS.nurture} /></div>
          </section>
          <section className="rpt-card rpt-sec">
            <div className="rpt-sec-hd"><h2>Pipeline health</h2><span className="rpt-sp" />{csvBtn('pipeline', COLS.pipeline)}<span className="d">All firms by owner and stage, as of {fmt(to)}.</span></div>
            <div className="rpt-tbl short"><Table rows={data.pipeline} cols={COLS.pipeline} /></div>
          </section>

          <dl className="rpt-defs">
            <dt>Real DM talks</dt><dd>Calls where the rep actually spoke to the decision maker. Estimated from the note{data.features?.callFields ? ' when the Call Tracker did not record who answered' : ' until the Call Tracker records "Spoke to"'}.</dd>
            <dt>Logged as DM</dt><dd>Calls logged with outcome "Decision maker", which today also includes many calls where a PA or colleague answered.</dd>
            <dt>Targets</dt><dd>Each rep's targets in the CRM (Admin → Reps), times the working days in the period. Meetings: the monthly target.</dd>
            <dt>Priority and next action</dt><dd>Rule-based, from the call notes. P1 Hot = meeting talk or interest in the last 14 days. P2 Warm = Suspect, Proposal, starred, an existing client, or a real DM conversation with a next step. P4 Nurture = timing, not looking, has a provider, bad number, or Lost. P3 = the rest. Outcome codes: {Object.entries(OC_NAME).map(([k, v]) => `${k} ${v}`).join(', ')}.</dd>
          </dl>
        </>
      )}

      {logRow && (
        <React.Fragment key={rowKey(logRow)}>
          <LogPanel row={logRow} today={today} callFields={!!data?.features?.callFields}
            onClose={() => setLogRow(null)} onSaved={onSaved} />
        </React.Fragment>
      )}
    </div>
  );
}
