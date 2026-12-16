/* ════════════════════════════════════════════════════════════════
   Daily KPI report — served at /daily-report.
   One rep, any period: the fresh-meetings chase, monthly calls and new
   companies, pro-rata asks, the period's activity, top follow-ups and
   meeting-stage firms, with an editable summary and a manager's note.
   Logic: shared/kpiCore.js (same code the server uses).
   Data:  GET /api/daily-report (server/routes/dailyReport.js, read-only).
   Saves: PUT /api/daily-report/targets/:rep and /note/:rep (admins, managers).
   Self-contained: its own CSS (.kd-*), nothing shared with other screens.
   ════════════════════════════════════════════════════════════════ */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useAppContext } from '../store';
import * as api from '../lib/api';
import '../../shared/kpiCore.js';
import './DailyReport.css';

const K: any = (globalThis as any).KPI;
type Row = Record<string, any>;

const todayIST = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Kolkata' });
const PAL = { ind: 'var(--kd-ind)', mut: 'var(--kd-mut)', ink: 'var(--kd-ink)', rule: 'var(--kd-rule)', soft: 'var(--kd-soft)', bar: 'var(--kd-bar)', barlt: 'var(--kd-barlt)', grn: 'var(--kd-grn)', grnlt: 'var(--kd-grnlt)', red: 'var(--kd-red)', halo: '#FFFFFF', F: 'inherit' };
const PRESETS: [string, string][] = [['yesterday', 'Last working day'], ['thisweek', 'This week so far'], ['lastweek', 'Last week'], ['thismonth', 'This month so far'], ['lastmonth', 'Last month'], ['fytd', 'Financial year so far'], ['custom', 'Custom dates']];
const TK: [string, string][] = [['mtg', 'Fresh meetings'], ['nw', 'New companies'], ['calls', 'Calls a working day'], ['li', 'LinkedIn a working day']];
const fmt = (n: number) => K.fmtN(n);

/* width of an element, for the SVG charts */
function useWidth(): [(el: HTMLDivElement | null) => void, number] {
  const [el, setEl] = useState<HTMLDivElement | null>(null);
  const [w, setW] = useState(0);
  useEffect(() => {
    if (!el) return;
    setW(el.clientWidth);
    const ro = new ResizeObserver(() => setW(el.clientWidth));
    ro.observe(el);
    return () => ro.disconnect();
  }, [el]);
  return [setEl, w];
}

const Pill = ({ s }: { s: string }) => (
  <span className={`kd-pill ${s === 'Overdue' ? 'r' : s === 'Due today' ? 'a' : s === 'Coming up' ? '' : 'm'}`}>{s === 'Due today' ? 'Due' : s}</span>
);

export default function DailyReport() {
  const { showToast } = useAppContext();
  const today = todayIST();
  const first = K.periodFor('yesterday', K.pd(today));

  const [reps, setReps] = useState<Row[]>([]);
  const [user, setUser] = useState<{ viewAll: boolean; canEdit: boolean; repId: string | null } | null>(null);
  const [rep, setRep] = useState('');
  const [preset, setPreset] = useState('yesterday');
  const [from, setFrom] = useState<string>(K.ymd(first[0]));
  const [to, setTo] = useState<string>(K.ymd(first[1]));
  const [res, setRes] = useState<Row | null>(null);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState('');
  const [tick, setTick] = useState(0);

  const [topFilter, setTopFilter] = useState('all');
  const [topN, setTopN] = useState(10);
  const [stFilter, setStFilter] = useState('active');
  const [stStage, setStStage] = useState('both');
  const [sumEdit, setSumEdit] = useState<string | null>(null);
  const [noteEdit, setNoteEdit] = useState<string | null>(null);
  const [noteMode, setNoteMode] = useState<'once' | 'keep' | null>(null);
  const [saving, setSaving] = useState('');
  const [tgOpen, setTgOpen] = useState(false);
  const [mailOpen, setMailOpen] = useState(false);
  const [mail, setMail] = useState<{ configured: boolean; from: string | null }>({ configured: false, from: null });

  /* ── reps ── */
  useEffect(() => {
    api.dailyReport.reps().then(r => {
      setReps(r.reps); setUser(r.user); if ((r as any).mail) setMail((r as any).mail);
      const ids = new Set(r.reps.map((x: Row) => x.id));
      const want = localStorage.getItem('kd-rep');
      const pick = (want && ids.has(want) && want) || (r.user.repId && ids.has(r.user.repId) && r.user.repId)
        || (r.reps.find((x: Row) => x.status === 'Active') || r.reps[0] || {}).id || '';
      setRep(pick);
      if (!pick) setErr(r.user.viewAll ? 'No reps found in the CRM.' : 'Your login is not linked to a rep.');
    }).catch(e => setErr(e.message || 'Could not load the reps.'));
  }, []);

  /* ── report data ── */
  const seq = useRef(0);
  useEffect(() => {
    if (!rep || !K.okDate(from) || !K.okDate(to)) return;
    const my = ++seq.current;
    setLoading(true);
    api.dailyReport.get({ rep, from, to })
      .then(r => { if (my === seq.current) { setRes(r); setErr(''); } })
      .catch(e => { if (my === seq.current) setErr(e.message || 'The report could not be loaded.'); })
      .finally(() => { if (my === seq.current) setLoading(false); });
  }, [rep, from, to, tick]);
  useEffect(() => { setSumEdit(null); }, [rep, to]);
  useEffect(() => { setNoteEdit(null); setNoteMode(null); }, [rep]);

  const repRow = useMemo(() => reps.find(r => r.id === rep && r.k_rep) || reps.find(r => r.id === rep) || {}, [reps, rep]);
  const repName = repRow.name || 'Rep';
  const repList = useMemo(() => {
    const seen = new Set<string>();
    return reps.filter(r => !seen.has(r.id) && seen.add(r.id))
      .sort((a, b) => (Number(a.status !== 'Active') - Number(b.status !== 'Active')) || String(a.name).localeCompare(String(b.name)));
  }, [reps]);

  const view = useMemo(() => {
    if (!res || res.rep !== rep) return null;
    const m = K.buildModel({ data: res.data, rep, repRow, from: res.from, to: res.to, targetsDoc: res.targetsDoc });
    const top = K.rankFollowups(res.data.follow, res.to), stage = K.rankStage(res.data.stage, res.to);
    return { m, top, stage, auto: K.autoSummary(m, top, stage, repName) as string };
  }, [res, rep, repRow, repName]);

  /* ── filters ── */
  const choosePreset = (p: string) => {
    setPreset(p);
    if (p === 'custom') return;
    const [a, b] = K.periodFor(p, K.pd(today));
    setFrom(K.ymd(a)); setTo(K.ymd(b));
  };
  const changeDate = (which: 'from' | 'to', v: string) => {
    if (!K.okDate(v)) return;
    let f = which === 'from' ? v : from, t = which === 'to' ? v : to;
    if (f > t) { if (which === 'from') t = f; else f = t; }
    if ((K.pd(t) - K.pd(f)) / K.DAY > 400) f = K.ymd(K.add(K.pd(t), -400));
    setPreset('custom'); setFrom(f); setTo(t);
  };

  /* ── summary and note ── */
  const noteDoc: Row = res?.noteDoc || {};
  const savedSummary = noteDoc.summary && noteDoc.summaryFor === res?.to && !noteDoc.summaryUsedAt ? String(noteDoc.summary) : null;
  const activeNote = noteDoc.note && !(noteDoc.noteMode === 'once' && noteDoc.noteUsedAt) ? String(noteDoc.note) : '';
  const sumText = sumEdit ?? savedSummary ?? view?.auto ?? '';
  const noteText = noteEdit ?? activeNote;
  const mode = noteMode ?? (noteDoc.noteMode === 'keep' ? 'keep' : 'once');
  const canEdit = !!user?.canEdit;

  const saveNote = async (patch: Row, what: string) => {
    setSaving(what);
    try {
      const doc = await api.dailyReport.saveNote(rep, patch);
      setRes(r => r && r.rep === rep ? { ...r, noteDoc: doc } : r);
      return true;
    } catch (e: any) { showToast(e.message || 'Could not save', 'err'); return false; }
    finally { setSaving(''); }
  };
  const sumRef = useRef<HTMLTextAreaElement>(null);
  useEffect(() => { const ta = sumRef.current; if (ta) { ta.style.height = 'auto'; ta.style.height = Math.max(170, ta.scrollHeight + 4) + 'px'; } }, [sumText]);

  /* ── charts ── */
  const [wormRef, wormW] = useWidth();
  const [callsRef, callsW] = useWidth();
  const [newRef, newW] = useWidth();
  const charts = useMemo(() => {
    if (!view) return null;
    const m = view.m, W = (w: number) => Math.max(300, w);
    return {
      worm: wormW ? K.wormSVG(m, W(wormW), Math.max(280, Math.min(380, W(wormW) * .42)), PAL) : '',
      calls: callsW ? K.barsSVG(m, m.calls, W(callsW), 240, PAL, K.callOpts(m, PAL)) : '',
      nw: newW ? K.barsSVG(m, m.nw, W(newW), 240, PAL, K.newOpts(m, PAL)) : '',
    };
  }, [view, wormW, callsW, newW]);

  /* ── lists ── */
  const TOPF: Record<string, [string, (r: Row) => boolean]> = {
    all: ['All', () => true], over: ['Overdue', r => r.status === 'Overdue'], today: ['Due next working day', r => r.status === 'Due today'],
    dm: ['Spoke to decision maker', r => r.dm], email: ['Asked for email', r => /e-?mail|drop (an|n|a)/i.test(r.notes || '')],
  };
  const okS = (r: Row) => stStage === 'both' || r.stage === stStage;

  const m = view?.m;
  const header = (
    <>
      <header className="kd-top">
        <div className="kd-brand">DiTech FAO <small>PRESALES CRM</small></div>
        <div className="kd-headrow">
          <div>
            <h1>{m ? K.reportTitle(m, repName) : 'Daily KPI report'}</h1>
            <p className="kd-sub">{m ? K.subtitle(m) : err ? '' : 'Loading…'}</p>
          </div>
          <span className={`kd-live ${res && !loading ? 'on' : ''}`}><i />
            {loading ? 'Reading the CRM…' : res ? `Live from the CRM · read ${new Date(res.readAt).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}` : 'Not loaded'}
          </span>
        </div>
      </header>
      <div className="kd-bar" role="group" aria-label="Report filters">
        <label>Rep<select value={rep} onChange={e => { setRep(e.target.value); localStorage.setItem('kd-rep', e.target.value); }} disabled={!user?.viewAll && repList.length <= 1}>
          {repList.map(r => <option key={r.id} value={r.id}>{r.name}{r.status === 'Active' ? '' : ' (inactive)'}</option>)}
        </select></label>
        <label>Period<select value={preset} onChange={e => choosePreset(e.target.value)}>
          {PRESETS.map(([k, t]) => <option key={k} value={k}>{t}</option>)}
        </select></label>
        <label>From<input type="date" value={from} max={today} onChange={e => changeDate('from', e.target.value)} /></label>
        <label>To<input type="date" value={to} max={today} onChange={e => changeDate('to', e.target.value)} /></label>
        <button className="kd-btn" type="button" onClick={() => setTgOpen(true)} disabled={!rep}>Targets</button>
        <button className="kd-btn" type="button" onClick={() => setTick(t => t + 1)} disabled={loading}>Refresh</button>
        <span className="kd-sp" />
        {canEdit && <button className="kd-btn pri" type="button" onClick={() => setMailOpen(true)} disabled={!view}>Email and schedule</button>}
      </div>
    </>
  );

  if (!view || !m) {
    return <div className="kd">{header}<main className="kd-main">{err ? <div className="kd-err kd-w12">{err}</div> : <div className="kd-empty kd-w12">Loading the report…</div>}</main></div>;
  }

  const P = m.P;
  const topAll: Row[] = view.top, stAll: Row[] = view.stage;
  const topRows = topAll.filter(TOPF[topFilter][1]).slice(0, topN);
  const stRows = stAll.filter(r => (stFilter === 'all' || r.active) && okS(r));

  /* calls-per-day strip for multi-day periods */
  let strip: React.ReactNode = null;
  if (!m.single && P.days.length >= 2 && P.wd <= 40) {
    const days: string[] = []; for (let x = new Date(m.F); x <= m.D; x = K.add(x, 1)) if (K.isWork(x)) days.push(K.ymd(x));
    const by: Row = Object.fromEntries(P.days.map((r: Row) => [r.d, r]));
    const tgt = K.targetResolver(res!.targetsDoc, repRow);
    const max = Math.max(...days.map(d => K.num((by[d] || {}).calls)), ...days.map(d => tgt(d.slice(0, 7)).calls), 1) * 1.1;
    const t0 = tgt(days[0].slice(0, 7)).calls;
    strip = <div>
      <div className="kd-note" style={{ marginBottom: 6 }}>Calls each working day · dashed line: daily target ({t0})</div>
      <div className="kd-strip" role="img" aria-label="Calls each working day in the period">
        <div className="tg" style={{ bottom: `${(t0 / max * 100).toFixed(1)}%` }} />
        {days.map(d => { const v = K.num((by[d] || {}).calls); return <div className="d" key={d}><span>{v}</span><i className={v < tgt(d.slice(0, 7)).calls ? 'lo' : ''} style={{ height: `${(v / max * 100).toFixed(1)}%` }} /></div>; })}
      </div>
      <div className="kd-striplab">{days.map(d => <span key={d}>{days.length > 12 ? +d.slice(8) : K.fmtD(K.pd(d)).replace(/ [A-Z][a-z]{2}$/, '')}</span>)}</div>
    </div>;
  }

  return (
    <div className="kd">
      {header}
      <main className="kd-main">
        {err && <div className="kd-err kd-w12">{err}</div>}

        <section className="kd-card kd-w12" aria-labelledby="kd-h-fb">
          <div><h2 id="kd-h-fb">Summary and feedback</h2><p className="kd-note">Written automatically from the figures below. {canEdit ? "Edit it to save your own version for this report's period." : 'Admins and managers can edit it and add a note.'}</p></div>
          <div className="kd-fb">
            <div>
              <h3><label htmlFor="kd-sum">Summary</label></h3>
              <textarea id="kd-sum" ref={sumRef} spellCheck value={sumText} readOnly={!canEdit} onChange={e => setSumEdit(e.target.value)} />
              <div className="kd-row" style={{ marginTop: 8 }}>
                {canEdit && <>
                  <button className="kd-chip" type="button" disabled={!!saving || sumEdit === null}
                    onClick={async () => { if (await saveNote({ summary: sumText.trim(), summaryFor: res!.to, summaryUsedAt: null }, 'sum')) setSumEdit(null); }}>Save my version</button>
                  <button className="kd-chip" type="button" disabled={!!saving || (!savedSummary && sumEdit === null)}
                    onClick={async () => { if (savedSummary) await saveNote({ summary: null }, 'sum'); setSumEdit(null); }}>Back to automatic</button>
                </>}
                <button className="kd-chip" type="button" onClick={() => navigator.clipboard?.writeText(sumText + (noteText ? `\n\nNote from the head of presales:\n${noteText}` : '')).then(() => showToast('Summary copied', 'ok'))}>Copy</button>
                <span className="kd-state">{saving === 'sum' ? 'Saving…' : sumEdit !== null ? 'Edited, not saved yet.' : savedSummary ? <><b>Your version</b> is saved for this report (to {K.fmtShort(K.pd(res!.to))}){noteDoc.summarySavedBy ? `, by ${noteDoc.summarySavedBy}` : ''}.</> : 'Automatic, from the CRM figures.'}</span>
              </div>
            </div>
            <div>
              <h3><label htmlFor="kd-fbn">Note from the head of presales</label></h3>
              <textarea id="kd-fbn" style={{ minHeight: 120 }} value={noteText} readOnly={!canEdit} onChange={e => setNoteEdit(e.target.value)}
                placeholder={canEdit ? 'Optional. For example: Great call volume. This week, push for meetings with the three firms that asked for an email.' : 'No note.'} />
              {canEdit && <>
                <div className="kd-radio" role="radiogroup" aria-label="How long the note stays" style={{ marginTop: 6 }}>
                  <label><input type="radio" name="kd-fbmode" checked={mode === 'once'} onChange={() => setNoteMode('once')} />Next email only</label>
                  <label><input type="radio" name="kd-fbmode" checked={mode === 'keep'} onChange={() => setNoteMode('keep')} />Until I remove it</label>
                </div>
                <div className="kd-row" style={{ marginTop: 4 }}>
                  <button className="kd-chip" type="button" disabled={!!saving}
                    onClick={async () => { const t = noteText.trim(); if (await saveNote(t ? { note: t, noteMode: mode, noteUsedAt: null } : { note: null }, 'note')) { setNoteEdit(null); setNoteMode(null); } }}>Save note</button>
                  <button className="kd-chip" type="button" disabled={!!saving || !noteDoc.note}
                    onClick={async () => { if (await saveNote({ note: null }, 'note')) { setNoteEdit(null); setNoteMode(null); } }}>Remove note</button>
                  <span className="kd-state">{saving === 'note' ? 'Saving…' : noteEdit !== null || noteMode !== null ? 'Not saved yet.' : activeNote ? <><b>Saved</b>{noteDoc.noteSavedBy ? ` by ${noteDoc.noteSavedBy}` : ''}: {noteDoc.noteMode === 'keep' ? 'stays until removed' : 'next email only'}.</> : 'No note.'}</span>
                </div>
              </>}
            </div>
          </div>
        </section>

        <section className="kd-card kd-w12" aria-labelledby="kd-h-per">
          <div><h2 id="kd-h-per">{m.single ? 'The day' : 'The period'}</h2>
            <p className="kd-note">{(m.single ? K.fmtLong(m.D) : `${K.fmtRange(m.F, m.D)}, ${P.wd} working days`) + (m.single && !K.isWork(m.D) ? ' · not a working day' : '') + ". Targets are worked out day by day from each month's targets."}</p></div>
          <div className="kd-tiles">
            {K.periodTiles(m).map(([a, b, c, cl]: string[]) => <div className="kd-tile" key={a}><div>{a}</div><b className={cl ? `kd-${cl}` : ''}>{b}</b><small>{c}</small></div>)}
          </div>
          {strip}
        </section>

        <section className="kd-card kd-w4" aria-labelledby="kd-h-chase">
          <div className="kd-note" id="kd-h-chase">The chase · fresh meetings this financial year</div>
          <div className="kd-big"><b>{m.total}</b><span>/ {m.goal}</span></div>
          <p className="kd-lead">{K.chaseLead(m)}</p>
          <div className="kd-stats">
            {K.chaseStats(m).map(([c, a, b, d]: string[]) => <div className={`kd-stat ${c}`} key={a}><div>{a}</div><b>{b}</b><small>{d}</small></div>)}
          </div>
        </section>
        <section className="kd-card kd-w8" aria-labelledby="kd-h-worm">
          <div><h2 id="kd-h-worm">The chase, month by month</h2><p className="kd-note">Like a cricket run chase: the line is fresh meetings added up through the year, the dashes are the target built from each month's target, the bars are each month's fresh meetings.</p></div>
          <div className="kd-chart" ref={wormRef} style={{ minHeight: 300 }} dangerouslySetInnerHTML={{ __html: charts?.worm || '' }} />
          <div className="kd-legend">
            {[['Fresh meetings so far', 'var(--kd-ind)', 'solid'], ['Target', 'var(--kd-mut)', 'dashed'], ['Needed from now', 'var(--kd-red)', 'dotted'], ['At the current rate', 'var(--kd-ind)', 'dotted']].map(([t, c, st]) =>
              <span key={t}><i style={{ borderTop: `3px ${st} ${c}` }} />{t}</span>)}
            <span><i className="box" style={{ background: 'var(--kd-soft)' }} />Fresh meetings in the month</span>
          </div>
        </section>
        <section className="kd-card kd-w6" aria-labelledby="kd-h-calls">
          <div><h2 id="kd-h-calls">Calls each month</h2><p className="kd-note">{K.callsNote(m)}</p></div>
          <div className="kd-chart" ref={callsRef} dangerouslySetInnerHTML={{ __html: charts?.calls || '' }} />
        </section>
        <section className="kd-card kd-w6" aria-labelledby="kd-h-new">
          <div><h2 id="kd-h-new">New companies reached each month</h2><p className="kd-note">{K.newNote(m)}</p></div>
          <div className="kd-chart" ref={newRef} dangerouslySetInnerHTML={{ __html: charts?.nw || '' }} />
        </section>

        <section className="kd-card kd-w12" aria-labelledby="kd-h-pro">
          <div><h2 id="kd-h-pro">{K.MONTHS_LONG[m.D.getUTCMonth()]}: what is needed, pro rata</h2><p className="kd-note">As at {K.fmtD(m.D)}: {m.wdDone} of {m.wdMonth} working days gone, {m.wdLeft} left.</p></div>
          <div className="kd-scroll"><table className="kd-t">
            <thead><tr><th>Measure</th><th className="n">Month target</th><th className="n">Done</th><th className="n">Should have by now</th><th className="n">Still to do</th><th>Needed each working day left</th></tr></thead>
            <tbody>{K.proRows(m).map((r: Row) => r.target == null
              ? <tr key={r.name}><td className="firm">{r.name}</td><td className="n">Not set</td><td className="n">{fmt(r.done)}</td><td className="n">–</td><td className="n">–</td><td><button className="kd-chip" type="button" onClick={() => setTgOpen(true)}>Set a target</button></td></tr>
              : <tr key={r.name}><td className="firm">{r.name}</td><td className="n">{fmt(r.target)}</td><td className="n"><b className={r.ok ? 'kd-good' : 'kd-bad'}>{fmt(r.done)}</b></td><td className="n">{fmt(r.should)}</td><td className="n">{fmt(r.left)}</td><td className={`act ${r.left && !r.ok ? 'kd-bad' : ''}`}>{r.text}</td></tr>)}
            </tbody>
          </table></div>
        </section>

        <section className="kd-card kd-w12" aria-labelledby="kd-h-top">
          <div className="kd-hd">
            <div><h2 id="kd-h-top">Top follow-ups</h2><p className="kd-note">Lead-stage firms contacted in the three weeks to {K.fmtD(m.D)}, ranked for {K.fmtD(K.nextWork(m.D))} by what they said, how recent it is and when they asked to be called. Meeting-stage firms are in their own list below.</p></div>
            <div className="kd-chips" role="group" aria-label="Filter follow-ups">
              {Object.entries(TOPF).map(([k, [t, f]]) => <button key={k} className="kd-chip" type="button" aria-pressed={topFilter === k} onClick={() => setTopFilter(k)}>{t}<span className="c">{topAll.filter(f).length}</span></button>)}
            </div>
          </div>
          <table className="kd-t kd-stack">
            <thead><tr><th style={{ width: '3em' }}>#</th><th style={{ width: '22%' }}>Firm and contact</th><th>Last contact and what they said</th><th style={{ width: '28%' }}>What to do</th><th style={{ width: '9em' }}>When</th></tr></thead>
            <tbody>{topRows.length ? topRows.map((r, i) => <tr key={r.id}>
              <td data-l="#"><b style={{ color: 'var(--kd-ind)' }}>{i + 1}</b></td>
              <td data-l="Firm"><div className="firm">{r.name}</div><div className="who">{r.contact_name || ''}{r.dm ? ' · spoke to decision maker' : ''}{+r.good_lead ? ' · ★ good lead' : ''}</div></td>
              <td data-l="Said"><div className="who">{K.ukTime(r.last_at)}</div><div className="said">{r.notes || 'No note'}</div></td>
              <td data-l="To do" className="act">{r.act}</td>
              <td data-l="When"><Pill s={r.status} />{r.due && <div className="who">{K.fmtShort(K.pd(r.due))}</div>}</td>
            </tr>) : <tr><td colSpan={5} className="kd-empty">Nothing in this view.</td></tr>}</tbody>
          </table>
          <div className="kd-chips"><button className="kd-chip" type="button" onClick={() => setTopN(n => n === 10 ? 20 : 10)}>{topN === 10 ? 'Show 20' : 'Show 10'}</button></div>
        </section>

        <section className="kd-card kd-w12" aria-labelledby="kd-h-stage">
          <div className="kd-hd">
            <div><h2 id="kd-h-stage">At meeting stage: Suspect and Proposal</h2><p className="kd-note">Firms this rep has spoken to this financial year that are at Suspect or Proposal, with the next step.</p></div>
            <div className="kd-chips" role="group" aria-label="Filter meeting-stage firms">
              {([['stf', 'active', 'Active (last 30 days)', (r: Row) => r.active && okS(r)], ['stf', 'all', 'All', okS], ['sts', 'Suspect', 'Suspect', (r: Row) => r.stage === 'Suspect'], ['sts', 'Proposal', 'Proposal', (r: Row) => r.stage === 'Proposal'], ['sts', 'both', 'Both stages', () => true]] as [string, string, string, (r: Row) => boolean][])
                .map(([g, k, t, f]) => <button key={g + k} className="kd-chip" type="button" aria-pressed={(g === 'stf' ? stFilter : stStage) === k} onClick={() => g === 'stf' ? setStFilter(k) : setStStage(k)}>{t}<span className="c">{stAll.filter(f).length}</span></button>)}
            </div>
          </div>
          <table className="kd-t kd-stack">
            <thead><tr><th style={{ width: '22%' }}>Firm and contact</th><th style={{ width: '7em' }}>Stage</th><th>Last contact and what they said</th><th style={{ width: '28%' }}>Next step</th><th style={{ width: '9em' }}>When</th></tr></thead>
            <tbody>{stRows.length ? stRows.map(r => <tr key={r.id}>
              <td data-l="Firm"><div className="firm">{r.name}{+r.good_lead ? ' ★' : ''}</div><div className="who">{r.contact_name || ''}</div></td>
              <td data-l="Stage"><span className={`kd-pill ${r.stage === 'Proposal' ? 'a' : ''}`}>{r.stage}</span></td>
              <td data-l="Said"><div className="who">{K.ukTime(r.last_at)}{r.n7 >= 3 ? ` · ${r.n7} calls in 7 days` : ''}</div><div className="said">{r.notes || 'No note'}</div></td>
              <td data-l="Next step" className="act">{r.act}</td>
              <td data-l="When"><Pill s={r.status} />{r.due && <div className="who">{K.fmtShort(K.pd(r.due))}</div>}</td>
            </tr>) : <tr><td colSpan={5} className="kd-empty">Nothing in this view.</td></tr>}</tbody>
          </table>
        </section>

        <section className="kd-card kd-w12">
          <p className="kd-note"><b>Stays the same:</b> targets, the year's chase line and how each figure is counted. <b>Changes with the dates:</b> the period tiles, the pro-rata asks and both lists, which are worked out as at the To date. Fresh meeting = the first meeting ever booked with a firm. New company = the first time anyone at DiTech contacted that firm. Calls = calls and follow-up calls. Working days leave out weekends and English bank holidays. Times in the lists are UK times.</p>
        </section>
      </main>

      {mailOpen && <EmailDialog rep={rep} repName={repName} m={m} from={res!.from} to={res!.to} summary={sumText} auto={view.auto} note={noteText} mail={mail}
        onClose={() => setMailOpen(false)} onSent={() => setTick(t => t + 1)} />}
      {tgOpen && <TargetsDialog rep={rep} repName={repName} repRow={repRow} to={res!.to} doc={res!.targetsDoc} canEdit={canEdit}
        onClose={() => setTgOpen(false)}
        onSaved={doc => { setRes(r => r && r.rep === rep ? { ...r, targetsDoc: doc } : r); setTgOpen(false); setSumEdit(null); showToast('Targets saved', 'ok'); }} />}
    </div>
  );
}

/* ── Targets: one row for every month, plus per-month changes ── */
function TargetsDialog({ rep, repName, repRow, to, doc, canEdit, onClose, onSaved }:
  { rep: string; repName: string; repRow: Row; to: string; doc: Row | null; canEdit: boolean; onClose: () => void; onSaved: (d: Row) => void }) {
  const base: Row = doc?.base || {}, mons: Row = doc?.months || {};
  const crm: Row = { mtg: 4, nw: '', calls: +repRow.k_calls || +repRow.calls_per_day || 50, li: +repRow.k_li || +repRow.linkedin_per_day || 10 };
  const months: Date[] = K.fyMonths(K.pd(to));
  const [vals, setVals] = useState<Record<string, string>>(() => {
    const v: Record<string, string> = {};
    TK.forEach(([k]) => { v[`base|${k}`] = String(base[k] ?? crm[k] ?? ''); });
    months.forEach(mm => { const ym = K.ymOf(mm); TK.forEach(([k]) => { v[`${ym}|${k}`] = mons[ym]?.[k] != null ? String(mons[ym][k]) : ''; }); });
    return v;
  });
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => { const h = (e: KeyboardEvent) => e.key === 'Escape' && onClose(); window.addEventListener('keydown', h); return () => window.removeEventListener('keydown', h); }, [onClose]);

  const save = useCallback(async () => {
    const out: Row = { base: {}, months: {} };
    Object.entries(vals).forEach(([key, v]) => {
      if (v === '') return;
      const [ym, k] = key.split('|'), n = Math.max(0, Math.round(+v));
      if (!Number.isFinite(n)) return;
      if (ym === 'base') out.base[k] = n; else (out.months[ym] = out.months[ym] || {})[k] = n;
    });
    // keep months of other financial years
    const fyM = new Set(months.map(K.ymOf));
    Object.keys(mons).forEach(ym => { if (!fyM.has(ym)) out.months[ym] = mons[ym]; });
    setBusy(true); setMsg('');
    try { onSaved(await api.dailyReport.saveTargets(rep, out)); }
    catch (e: any) { setMsg(e.message || 'Could not save.'); }
    finally { setBusy(false); }
  }, [vals, rep]); // eslint-disable-line react-hooks/exhaustive-deps

  const cell = (ym: string, k: string, label: string) => (
    <td key={k}><input type="number" min={0} step={1} inputMode="numeric" disabled={!canEdit} aria-label={`${label} ${TK.find(t => t[0] === k)![1]}`}
      value={vals[`${ym}|${k}`]} placeholder={ym === 'base' ? (k === 'nw' ? 'Not set' : '') : vals[`base|${k}`]}
      onChange={e => setVals(v => ({ ...v, [`${ym}|${k}`]: e.target.value }))} /></td>
  );
  return (
    <div className="kd-ov" role="dialog" aria-modal="true" aria-labelledby="kd-h-tg" onMouseDown={e => e.target === e.currentTarget && onClose()}>
      <div className="kd-dlg">
        <h3 id="kd-h-tg">Targets</h3>
        <p className="kd-small">{repName} · {K.fyLabel(K.pd(to))}. {canEdit ? 'Saved for everyone who opens this report.' : 'Only admins and managers can change these.'}</p>
        <div className="kd-scroll"><table className="kd-t kd-tgt">
          <thead><tr><th>Month</th>{TK.map(([k, t]) => <th className="n" key={k}>{t}</th>)}</tr></thead>
          <tbody>
            <tr className="all"><td><b>Every month</b></td>{TK.map(([k]) => cell('base', k, 'Every month'))}</tr>
            {months.map(mm => { const ym = K.ymOf(mm); return <tr key={ym}><td>{K.MN[mm.getUTCMonth()]} {mm.getUTCFullYear()}</td>{TK.map(([k]) => cell(ym, k, ym))}</tr>; })}
          </tbody>
        </table></div>
        <p className="kd-small">Fill the "Every month" row for the usual target, and a month's own row only where it differs (for example fewer meetings in December). Empty month cells use the "Every month" row.</p>
        {msg && <div className="kd-msg bad">{msg}</div>}
        <div className="kd-acts">
          <button className="kd-btn2" type="button" onClick={onClose}>{canEdit ? 'Cancel' : 'Close'}</button>
          {canEdit && <button className="kd-btn2 pri" type="button" onClick={save} disabled={busy}>{busy ? 'Saving…' : 'Save targets'}</button>}
        </div>
      </div>
    </div>
  );
}

/* ── Email: send now, or schedule ── */
function svgToPng(svg: string, W: number, H: number): Promise<string | null> {
  return new Promise(resolve => {
    try {
      const img = new Image();
      img.onload = () => {
        try {
          const c = document.createElement('canvas'); c.width = W * 2; c.height = H * 2;
          const x = c.getContext('2d')!; x.fillStyle = '#fff'; x.fillRect(0, 0, c.width, c.height); x.scale(2, 2); x.drawImage(img, 0, 0, W, H);
          resolve(c.toDataURL('image/png').split(',')[1]);
        } catch { resolve(null); }
      };
      img.onerror = () => resolve(null);
      img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
    } catch { resolve(null); }
  });
}
const splitMails = (s: string) => s.split(/[,;\s]+/).map(x => x.trim()).filter(Boolean);
const DOWS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday'];

function EmailDialog({ rep, repName, m, from, to, summary, auto, note, mail, onClose, onSent }:
  { rep: string; repName: string; m: any; from: string; to: string; summary: string; auto: string; note: string; mail: { configured: boolean; from: string | null };
    onClose: () => void; onSent: () => void }) {
  const saved = (() => { try { return JSON.parse(localStorage.getItem('kd-mail') || '{}')[rep] || {}; } catch { return {}; } })();
  const [tab, setTab] = useState<'now' | 'sch'>('now');
  const [mTo, setMTo] = useState<string>(saved.to || '');
  const [mCc, setMCc] = useState<string>(saved.cc || '');
  const [subj, setSubj] = useState<string>(K.subjectFor(m.single ? 'daily' : 'range', m, repName));
  const [msg, setMsg] = useState<{ kind: string; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [freq, setFreq] = useState('daily');
  const [day, setDay] = useState('1');
  const [time, setTime] = useState('10:00');
  const [list, setList] = useState<Row[] | null>(null);
  const [confirmStop, setConfirmStop] = useState('');
  useEffect(() => { const h = (e: KeyboardEvent) => e.key === 'Escape' && onClose(); window.addEventListener('keydown', h); return () => window.removeEventListener('keydown', h); }, [onClose]);
  const loadList = useCallback(() => { api.dailyReport.schedules(rep).then(r => setList(r.schedules)).catch(e => setMsg({ kind: 'bad', text: e.message })); }, [rep]);
  useEffect(() => { if (tab === 'sch' && list === null) loadList(); }, [tab, list, loadList]);
  const remember = () => { try { const all = JSON.parse(localStorage.getItem('kd-mail') || '{}'); all[rep] = { to: mTo, cc: mCc }; localStorage.setItem('kd-mail', JSON.stringify(all)); } catch { /* ignore */ } };

  const sendNow = async () => {
    setBusy(true); setMsg({ kind: 'info', text: 'Drawing the charts…' });
    try {
      const pngs: (string | null)[] = [];
      for (const c of K.mailCharts(m)) pngs.push(await svgToPng(c.svg, c.w, c.h));
      setMsg({ kind: 'info', text: 'Sending…' });
      const r = await api.dailyReport.send({ rep, from, to, recipients: splitMails(mTo), cc: splitMails(mCc), subject: subj,
        summary: summary.trim() === auto.trim() ? null : summary, note, pngs, origin: window.location.origin });
      remember();
      setMsg({ kind: 'ok', text: `Sent to ${r.recipients.join(', ')} at ${new Date().toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}.${r.charts < 3 ? ' Some charts could not be drawn and were left out.' : ''}` });
      onSent();
    } catch (e: any) { setMsg({ kind: 'bad', text: e.message || 'Could not send.' }); }
    finally { setBusy(false); }
  };
  const addSchedule = async () => {
    setBusy(true); setMsg(null);
    try {
      const s = await api.dailyReport.addSchedule({ rep, freq, day: freq === 'daily' ? null : +day, time, recipients: splitMails(mTo), cc: splitMails(mCc) });
      remember(); loadList();
      setMsg({ kind: 'ok', text: `Scheduled: ${s.text}, to ${s.recipients.join(', ')}. Use "Send a test now" to check it.` });
    } catch (e: any) { setMsg({ kind: 'bad', text: e.message || 'Could not save.' }); }
    finally { setBusy(false); }
  };
  const test = async (id: string) => {
    setBusy(true); setMsg({ kind: 'info', text: 'Sending a test…' });
    try { const r = await api.dailyReport.testSchedule(id); setMsg({ kind: 'ok', text: `Test sent: ${r.subject}.${r.charts < 3 ? ' Charts could not be drawn on the server, so they were left out.' : ''}` }); loadList(); }
    catch (e: any) { setMsg({ kind: 'bad', text: e.message || 'Could not send.' }); loadList(); }
    finally { setBusy(false); }
  };
  const stop = async (id: string) => {
    if (confirmStop !== id) { setConfirmStop(id); return; }
    setBusy(true);
    try { await api.dailyReport.stopSchedule(id); setConfirmStop(''); setMsg({ kind: 'ok', text: 'Stopped. No more emails will go for that schedule.' }); loadList(); }
    catch (e: any) { setMsg({ kind: 'bad', text: e.message || 'Could not stop it.' }); }
    finally { setBusy(false); }
  };
  const covers = freq === 'daily' ? 'Each email covers the last working day (on Monday: Friday), with the follow-ups for the day it is sent.'
    : freq === 'weekly' ? 'Each email covers the last full week, Monday to Sunday.' : 'Each email covers the last full calendar month.';
  const ord = (n: number) => n + (n % 10 === 1 && n !== 11 ? 'st' : n % 10 === 2 && n !== 12 ? 'nd' : n % 10 === 3 && n !== 13 ? 'rd' : 'th');

  return (
    <div className="kd-ov" role="dialog" aria-modal="true" aria-labelledby="kd-h-mail" onMouseDown={e => e.target === e.currentTarget && onClose()}>
      <div className="kd-dlg" style={{ maxWidth: 620 }}>
        <h3 id="kd-h-mail">Email this report</h3>
        <div className="kd-tabs" role="tablist">
          <button className="kd-tab" role="tab" type="button" aria-selected={tab === 'now'} onClick={() => { setTab('now'); setMsg(null); }}>Send now</button>
          <button className="kd-tab" role="tab" type="button" aria-selected={tab === 'sch'} onClick={() => { setTab('sch'); setMsg(null); }}>Schedule</button>
        </div>
        {!mail.configured && <div className="kd-msg bad">Email is not set up on the server yet. Add SMTP_HOST, SMTP_USER and SMTP_PASS to the server's environment variables, then restart it.</div>}
        {tab === 'sch' && <div>
          <div className="kd-small" style={{ marginBottom: 6 }}>Scheduled for {repName}</div>
          {list === null ? <p className="kd-small">Loading…</p> : !list.length ? <p className="kd-small">Nothing scheduled for this rep yet.</p> : list.map(s =>
            <div className="kd-sch" key={s.id}>
              <div><b>{s.text}</b>
                <div className="kd-small">To {s.recipients.join(', ')}{s.cc?.length ? ` · copy ${s.cc.join(', ')}` : ''}</div>
                {s.last && <div className="kd-small" style={{ color: s.last.ok ? 'var(--kd-grn)' : 'var(--kd-red)' }}>{s.last.ok ? 'Last sent' : 'Last try failed'}{s.last.test ? ' (test)' : ''} {s.last.at.slice(0, 16)} IST{s.last.ok ? '' : `: ${s.last.error}`}</div>}
              </div>
              <div className="kd-row">
                <button className="kd-chip" type="button" disabled={busy || !mail.configured} onClick={() => test(s.id)}>Send a test now</button>
                <button className="kd-chip" type="button" disabled={busy} onClick={() => stop(s.id)}>{confirmStop === s.id ? 'Stop: are you sure?' : 'Stop'}</button>
              </div>
            </div>)}
          <h4 style={{ fontSize: 15, margin: '14px 0 0' }}>New schedule for {repName}</h4>
        </div>}
        {tab === 'now'
          ? <p className="kd-small">Sends the report on screen ({m.single ? K.fmtLong(m.D) : K.fmtRange(m.F, m.D)}), with its charts and the summary{note.trim() ? ' and note' : ''} as they are now{mail.from ? `, from ${mail.from}` : ''}.</p>
          : <><div className="kd-g3">
              <label className="kd-f">How often<select value={freq} onChange={e => { setFreq(e.target.value); setDay('1'); }}><option value="daily">Daily, Mon to Fri</option><option value="weekly">Weekly</option><option value="monthly">Monthly</option></select></label>
              <label className="kd-f" style={{ visibility: freq === 'daily' ? 'hidden' : 'visible' }}>Day<select value={day} onChange={e => setDay(e.target.value)}>
                {freq === 'weekly' ? DOWS.map((x, i) => <option key={x} value={i + 1}>{x}</option>) : [...Array(28)].map((_, i) => <option key={i} value={i + 1}>{ord(i + 1)} of the month</option>)}
              </select></label>
              <label className="kd-f">Time, India<input type="time" value={time} onChange={e => setTime(e.target.value)} /></label>
            </div><p className="kd-small">{covers}</p></>}
        <label className="kd-f">To<input type="text" inputMode="email" value={mTo} onChange={e => setMTo(e.target.value)} placeholder="name@company.com, other@company.com" /></label>
        <label className="kd-f">Copy to (optional)<input type="text" inputMode="email" value={mCc} onChange={e => setMCc(e.target.value)} /></label>
        {tab === 'now' && <label className="kd-f">Subject<input type="text" value={subj} onChange={e => setSubj(e.target.value)} /></label>}
        {msg && <div className={`kd-msg ${msg.kind}`} role="status">{msg.text}</div>}
        <div className="kd-acts">
          <button className="kd-btn2" type="button" onClick={onClose}>Close</button>
          {tab === 'now'
            ? <button className="kd-btn2 pri" type="button" disabled={busy || !mail.configured} onClick={sendNow}>{busy ? 'Sending…' : 'Send now'}</button>
            : <button className="kd-btn2 pri" type="button" disabled={busy} onClick={addSchedule}>Create schedule</button>}
        </div>
        {tab === 'sch' && <p className="kd-small">Each run reads the CRM afresh and uses the targets, and the summary or note saved on this page. An edited summary goes out once, in the email for the day it was saved for.</p>}
      </div>
    </div>
  );
}
