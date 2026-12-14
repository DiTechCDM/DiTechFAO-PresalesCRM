/* ════════════════════════════════════════════════════════════════
   Reports tab (/reports) API — mounted at /api/reports behind the
   normal CRM login (verifyToken).

   GET  /api/reports?report=all|reps&from=YYYY-MM-DD&to=YYYY-MM-DD[&rep=<reps.id>]
        Read-only. Dates are CRM (IST) dates, inclusive. A user without
        "viewAll" only ever gets their own rep's numbers (forced here).

   POST /api/reports/actions   { action, firm_id, … }
        The work queue: precheck | log_call | log_message | snooze | change_stage.
        One save = one transaction: the call, the firm (last contact,
        follow-up, stage) and the reminders, then one audit_log entry.

   Ported from the PHP handoff (reports_api.php / reports_actions.php).
   Differences from the handoff, on purpose:
     • ids are UUIDs, like the rest of this CRM;
     • reminders closed here get done_by_id = the signed-in USER
       (the column references users.id — the handoff wrote a rep id);
     • no CSRF token: the API uses a Bearer token, not a cookie;
     • timestamps follow this CRM: logged_at / created_at in IST
       (nowIST), updated_at / done_at = NOW() as the other routes do.
   ════════════════════════════════════════════════════════════════ */
import { Router } from 'express';
import { v4 as uuid } from 'uuid';
import pool, { logAudit, auditCtx, nowIST, todayIST } from '../db.js';
import {
  q, rptView, hasColumn, addDays,
  rReps, rSummary, rDaily, rActions, rResponses, rHours, rOvercalled, rMeetings, rNurture, rPipeline,
} from './reportsSql.js';

const router = Router();

class UserError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

/* ── Who is asking: role, permissions and linked rep ── */
async function reportUser(req) {
  const [rows] = await pool.query(
    `SELECT u.id, u.name, u.role, u.perms, u.linked_rep_id, r.id AS rep_by_name
     FROM users u LEFT JOIN reps r ON r.name = u.name
     WHERE u.id = ? LIMIT 1`, [req.user?.id]);
  if (!rows.length) throw new UserError(401, 'Please sign in again.');
  const u = rows[0];
  let perms = {};
  try {
    if (u.perms) perms = typeof u.perms === 'string' ? JSON.parse(u.perms) : u.perms;
    else {
      const [rp] = await pool.query("SELECT value FROM admin_settings WHERE category='role_perm' AND key_name=?", [u.role]);
      if (rp.length) perms = JSON.parse(rp[0].value);
    }
  } catch { perms = {}; }
  const isAdmin = u.role === 'admin';
  if (!isAdmin && perms.viewReports === false) throw new UserError(403, 'Your role does not have access to reports.');
  return {
    id: u.id,
    name: u.name,
    role: u.role,
    viewAll: isAdmin || perms.viewAll === true,
    repId: u.linked_rep_id || u.rep_by_name || null,
  };
}

function validDate(s, fallback) {
  if (s === undefined || s === null || s === '') return fallback;
  s = String(s);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || addDays(s, 0) !== s) throw new UserError(400, `Bad date: ${s}. Use YYYY-MM-DD.`);
  return s;
}

function sendError(res, err, where) {
  if (err instanceof UserError) return res.status(err.status).json({ error: err.message });
  console.error(where, err);
  res.status(500).json({ error: where.startsWith('POST') ? 'Nothing was saved. Please try again.' : 'The report could not be loaded.' });
}

/* ═══════════════════════════ GET ═══════════════════════════ */

router.get('/', async (req, res) => {
  try {
    const user = await reportUser(req);
    const report = String(req.query.report || 'all');
    if (report === 'reps') return res.json(await rReps());
    if (report !== 'all') throw new UserError(400, 'Unknown report: ' + report);

    const today = todayIST();
    let from = validDate(req.query.from, today);
    let to = validDate(req.query.to, from);
    if (to < from) [from, to] = [to, from];
    const days = Math.round((Date.parse(to) - Date.parse(from)) / 86400000) + 1;
    if (days > 400) throw new UserError(400, 'Pick a range of 400 days or less.');

    // A user without viewAll only ever sees their own rep. Others may pick any rep, or all.
    let rep = String(req.query.rep || '');
    if (!user.viewAll) {
      if (!user.repId) throw new UserError(403, 'Your login is not linked to a rep.');
      rep = user.repId;
    }

    const P = {
      from: `${from} 00:00:00`,
      to: `${addDays(to, 1)} 00:00:00`,
      prev_from: `${addDays(from, -days)} 00:00:00`,
      prev_to: `${from} 00:00:00`,
      sig_from: `${addDays(from, -14)} 00:00:00`,
      n_from: `${addDays(to, -120)} 00:00:00`,
      asof: to,
      rep,
    };
    const callFields = (await hasColumn('calls', 'spoke_to')) && (await hasColumn('calls', 'response_code'));
    const ctx = { V: rptView({ callFields }), P, REP_V: rep !== '' ? ' AND v.rep_id = :rep' : '', rep, from, to, today, days };

    // One after another: these are small queries and this keeps the shared pool free for the CRM.
    const out = {
      period: { from, to, days, rep, today },
      user: { name: user.name, role: user.role, viewAll: user.viewAll, repId: user.repId },
      features: { callFields },
      summary: await rSummary(ctx),
      daily: await rDaily(ctx),
      actions: await rActions(ctx),
      responses: await rResponses(ctx),
      hours: await rHours(ctx),
      overcalled: await rOvercalled(ctx),
      meetings: await rMeetings(ctx),
      nurture: await rNurture(ctx),
      pipeline: await rPipeline(ctx),
      reps: await rReps(),
    };
    res.set('Cache-Control', 'no-store').json(out);
  } catch (err) {
    sendError(res, err, 'GET /reports');
  }
});

/* ══════════════════════ POST /actions ══════════════════════ */

const OUTCOMES = ['dm', 'gk', 'vm', 'na', 'mtg', 'cb', 'in', 'ni', 'em'];
const STAGES = ['Lead', 'Suspect', 'Proposal', 'Win', 'Lost'];
const SPOKE_TO = ['dm', 'gatekeeper', 'colleague', 'voicemail', 'nobody'];
const RESPONSES = ['Meeting or interest', 'Asked for email', 'Call back at a time', 'DM unavailable or busy',
  'Busy season - call Jan or Feb', 'Not looking', 'Already has team or provider', 'Bad or no number',
  'Discussing internally', 'Other'];
const REM_TYPES = ['follow-up', 'meeting', 'task', 'linkedin', 'proposal'];
const CREATED_FROM = 'reports-queue';

function str(b, k, max, required = false) {
  const v = b && b[k] !== undefined && b[k] !== null ? String(b[k]).trim() : '';
  if (v === '') {
    if (required) throw new UserError(400, `Please fill in ${k.replace(/_/g, ' ')}.`);
    return null;
  }
  if (v.length > max) throw new UserError(400, `${k.replace(/_/g, ' ')} is too long (max ${max} characters).`);
  return v;
}
function oneOf(v, allowed, name) {
  if (v !== null && !allowed.includes(v)) throw new UserError(400, `Unknown ${name}: ${v}.`);
  return v;
}

/** UK wall-clock date + time → IST date and time, as this CRM stores them. */
function londonOffsetMs(utcMs) {
  const s = new Date(utcMs).toLocaleString('sv-SE', { timeZone: 'Europe/London' });
  return Date.parse(s.replace(' ', 'T') + 'Z') - Math.floor(utcMs / 1000) * 1000;
}
export function ukToIst(date, timeUk) {
  const ok = /^\d{4}-\d{2}-\d{2}$/.test(date) && addDays(date, 0) === date && /^([01]\d|2[0-3]):[0-5]\d$/.test(timeUk);
  if (!ok) throw new UserError(400, `Bad date or time: ${date} ${timeUk}. Use YYYY-MM-DD and HH:MM (UK time).`);
  const [y, m, d] = date.split('-').map(Number);
  const [hh, mm] = timeUk.split(':').map(Number);
  const wall = Date.UTC(y, m - 1, d, hh, mm);
  let utc = wall - londonOffsetMs(wall);
  utc = wall - londonOffsetMs(utc);
  const ist = new Date(utc).toLocaleString('sv-SE', { timeZone: 'Asia/Kolkata' });
  return [ist.slice(0, 10), ist.slice(11, 19)];
}

/** Next step: { date, time_uk, title, type, notes } → IST, or null when not given. */
function nextStep(n, defaults = {}) {
  if (!n || typeof n !== 'object') return null;
  n = { ...defaults, ...n };
  const date = str(n, 'date', 10, true);
  const time = str(n, 'time_uk', 5) ?? '10:00';
  const [istDate, istTime] = ukToIst(date, time);
  if (istDate < todayIST()) throw new UserError(400, 'The next step date is in the past.');
  return {
    ist_date: istDate,
    ist_time: istTime,
    title: str(n, 'title', 300) ?? 'Follow up',
    type: oneOf(str(n, 'type', 20) ?? 'follow-up', REM_TYPES, 'reminder type'),
    notes: str(n, 'notes', 2000),
  };
}

async function loadFirm(conn, firmId, lock) {
  const [rows] = await conn.query(
    `SELECT id, name, stage, notes, follow_up, last_contact FROM firms WHERE id = ?${lock ? ' FOR UPDATE' : ''}`, [firmId]);
  if (!rows.length) throw new UserError(404, 'Firm not found.');
  return rows[0];
}

async function callsLast7d(conn, firmId) {
  const [rows] = await conn.query('SELECT COUNT(*) AS n FROM calls WHERE firm_id = ? AND logged_at > ? - INTERVAL 7 DAY', [firmId, nowIST()]);
  return Number(rows[0].n);
}

function parseHistory(txt) {
  if (!txt) return [];
  try { const v = JSON.parse(txt); return Array.isArray(v) ? v : []; } catch { return []; }
}

const SAVED_LABEL = { log_call: 'Call logged', log_message: 'Message logged', snooze: 'Snoozed', change_stage: 'Stage changed' };

/** The save, in ONE transaction. Mirrors the Call Tracker's POST /calls
 *  (call row + firm last_contact / follow_up / stage), then handles reminders. */
async function save(req, user, rep, firmId, { action, call, next, meeting, newStage, stageNote, closeOpen }) {
  const conn = await pool.getConnection();
  const now = nowIST();
  const today = todayIST();
  let firm, firmAfter, callId = null, closed = 0;
  const reminderIds = [];
  try {
    await conn.beginTransaction();
    firm = await loadFirm(conn, firmId, true);

    // Booking a meeting moves a Lead (or no stage) to Suspect, unless a stage was chosen.
    if (newStage === null && call && call.outcome === 'mtg' && ['', 'Lead'].includes(firm.stage || '')) newStage = 'Suspect';

    if (call) {
      // Same rep, firm, type, outcome and note in the last 2 minutes = a double click.
      const [dup] = await conn.query(
        `SELECT id FROM calls WHERE rep_id = ? AND firm_id = ? AND type = ? AND outcome = ? AND notes = ? AND logged_at > ? - INTERVAL 2 MINUTE`,
        [rep.id, firmId, call.type, call.outcome, call.notes, now]);
      if (dup.length) throw new UserError(409, 'This was already saved a moment ago.');

      callId = uuid();
      const cols = ['id', 'rep_id', 'firm_id', 'firm_name', 'contact_name', 'rep_name', 'type', 'outcome', 'stage_at_time', 'notes', 'follow_up_date', 'meeting_date', 'logged_at'];
      const vals = [callId, rep.id, firmId, firm.name, call.contact_name, rep.name, call.type, call.outcome,
        firm.stage || null, call.notes, next?.ist_date ?? null, meeting?.ist_date ?? null, now];
      for (const c of ['spoke_to', 'response_code']) {   // only once the optional Call Tracker fields exist
        if (call[c] !== null && await hasColumn('calls', c)) { cols.push(c); vals.push(call[c]); }
      }
      await conn.query(`INSERT INTO calls (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`, vals);
    }

    // Firm: last contact, next follow-up, stage, and a dated note line when the stage changes.
    const sets = ['updated_at = NOW()'];
    const args = [];
    if (call) { sets.push('last_contact = ?'); args.push(today); }
    if (next || meeting) { sets.push('follow_up = ?'); args.push((next || meeting).ist_date); }
    const stageChanges = newStage !== null && newStage !== (firm.stage || '');
    if (stageChanges) {
      sets.push('stage = ?'); args.push(newStage);
      const d = new Date(today + 'T00:00:00Z').toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'UTC' });
      const line = `${d} - ${rep.name}: stage ${firm.stage || 'none'} -> ${newStage}${stageNote ? `. ${stageNote}` : ''}`;
      sets.push(`notes = CONCAT(COALESCE(notes, ''), IF(COALESCE(notes, '') = '', '', '\\n'), ?)`); args.push(line);
    }
    args.push(firmId);
    await conn.query(`UPDATE firms SET ${sets.join(', ')} WHERE id = ?`, args);

    // Reminders: close this rep's open ones for the firm, then add the next step (and the meeting).
    if (closeOpen && (next || meeting || call)) {
      const withHistory = await hasColumn('reminders', 'history');
      const [open] = await conn.query(
        `SELECT id${withHistory ? ', history' : ''} FROM reminders WHERE firm_id = ? AND rep_id = ? AND done = 0 FOR UPDATE`, [firmId, rep.id]);
      for (const r of open) {
        if (withHistory) {
          const list = parseHistory(r.history);
          list.push({ at: now, by: user.name, text: `Done from Reports (${SAVED_LABEL[action] || action})` });
          await conn.query('UPDATE reminders SET done = 1, done_at = NOW(), done_by_id = ?, updated_at = NOW(), history = ? WHERE id = ?',
            [user.id, JSON.stringify(list.slice(-100)), r.id]);
        } else {
          await conn.query('UPDATE reminders SET done = 1, done_at = NOW(), done_by_id = ?, updated_at = NOW() WHERE id = ?', [user.id, r.id]);
        }
      }
      closed = open.length;
    }
    for (const r of [next, meeting].filter(Boolean)) {
      const rid = uuid();
      await conn.query(
        `INSERT INTO reminders (id, rep_id, firm_id, call_id, type, title, notes, due_date, due_time, done, created_from, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
        [rid, rep.id, firmId, callId, r.type, r.title, r.notes, r.ist_date, r.ist_time, CREATED_FROM, now]);
      reminderIds.push(rid);
    }

    await conn.commit();
    firmAfter = await loadFirm(conn, firmId, false);
  } catch (err) {
    await conn.rollback().catch(() => {});
    throw err;
  } finally {
    conn.release();
  }

  logAudit({
    ...auditCtx(req), action: `reports.${action}`, tableName: call ? 'calls' : 'firms', recordId: callId || firmId,
    recordName: `${rep.name} → ${firm.name}`,
    oldValue: { stage: firm.stage, follow_up: firm.follow_up, last_contact: firm.last_contact },
    newValue: {
      ...(call ? { type: call.type, outcome: call.outcome } : {}),
      stage: firmAfter.stage, follow_up: firmAfter.follow_up, last_contact: firmAfter.last_contact,
      reminders_added: reminderIds.length, reminders_closed: closed,
    },
  });

  return {
    ok: true,
    call_id: callId,
    reminder_ids: reminderIds,
    reminders_closed: closed,
    firm: { stage: firmAfter.stage, follow_up: firmAfter.follow_up, last_contact: firmAfter.last_contact },
    calls_last_7d: await callsLast7d(pool, firmId),
  };
}

router.post('/actions', async (req, res) => {
  try {
    const user = await reportUser(req);
    const b = req.body && typeof req.body === 'object' ? req.body : {};
    const action = String(b.action || '');
    const firmId = str(b, 'firm_id', 36, true);

    // Who the activity is for. Without viewAll you always log as yourself;
    // with viewAll you may log for the rep whose row it is.
    const repId = user.viewAll ? String(b.rep_id || user.repId || '') : String(user.repId || '');
    const [reps] = await pool.query('SELECT id, name FROM reps WHERE id = ?', [repId]);
    if (!reps.length) throw new UserError(403, 'Your login is not linked to a rep, so nothing can be logged.');
    const rep = reps[0];

    if (action === 'precheck') {
      const f = await loadFirm(pool, firmId, false);
      const [open] = await pool.query(
        'SELECT id, title, due_date, due_time FROM reminders WHERE firm_id = ? AND rep_id = ? AND done = 0 ORDER BY due_date', [firmId, rep.id]);
      const n7 = await callsLast7d(pool, firmId);
      return res.json({
        firm: { id: f.id, name: f.name, stage: f.stage, follow_up: f.follow_up, last_contact: f.last_contact },
        rep: { id: rep.id, name: rep.name },
        calls_last_7d: n7,
        warning: n7 >= 4 ? `This firm has had ${n7} calls in the last 7 days. Try email or LinkedIn instead.` : null,
        open_reminders: open,
      });
    }

    const closeOpen = b.close_open_reminders === undefined || !!b.close_open_reminders;
    let result;
    if (action === 'log_call') {
      const outcome = oneOf(str(b, 'outcome', 20, true), OUTCOMES, 'outcome');
      const call = {
        type: oneOf(str(b, 'type', 20) ?? 'call', ['call', 'followup'], 'type'),
        outcome,
        notes: str(b, 'notes', 5000, true),
        contact_name: str(b, 'contact_name', 150),
        spoke_to: oneOf(str(b, 'spoke_to', 20), SPOKE_TO, 'spoke to'),
        response_code: oneOf(str(b, 'response_code', 40), RESPONSES, 'response'),
      };
      let meeting = null;
      if (outcome === 'mtg') {
        if (!b.meeting || typeof b.meeting !== 'object' || !b.meeting.date) throw new UserError(400, 'Add the meeting date and UK time.');
        meeting = nextStep(b.meeting, { type: 'meeting', title: 'Meeting: ' + (call.contact_name || 'prospect') });
      }
      result = await save(req, user, rep, firmId, {
        action, call, next: nextStep(b.next), meeting,
        newStage: oneOf(str(b, 'new_stage', 20), STAGES, 'stage'), stageNote: null, closeOpen,
      });
    } else if (action === 'log_message') {
      const channel = oneOf(str(b, 'channel', 20, true), ['email', 'linkedin'], 'channel');
      const call = {
        type: channel,
        outcome: 'em', // message sent. Past emails / LinkedIn were often logged as 'gk', which the reports now ignore.
        notes: str(b, 'notes', 5000, true),
        contact_name: str(b, 'contact_name', 150),
        spoke_to: null,
        response_code: null,
      };
      result = await save(req, user, rep, firmId, { action, call, next: nextStep(b.next), meeting: null, newStage: null, stageNote: null, closeOpen });
    } else if (action === 'snooze') {
      const next = nextStep(b.next);
      if (!next) throw new UserError(400, 'Pick the date to come back to this firm.');
      result = await save(req, user, rep, firmId, { action, call: null, next, meeting: null, newStage: null, stageNote: null, closeOpen: true });
    } else if (action === 'change_stage') {
      const stage = oneOf(str(b, 'new_stage', 20, true), STAGES, 'stage');
      result = await save(req, user, rep, firmId, { action, call: null, next: null, meeting: null, newStage: stage, stageNote: str(b, 'note', 2000), closeOpen: false });
    } else {
      throw new UserError(400, 'Unknown action.');
    }
    res.json(result);
  } catch (err) {
    sendError(res, err, 'POST /reports/actions');
  }
});

export default router;
