/* ════════════════════════════════════════════════════════════════
   Daily KPI report (/daily-report) API — mounted at /api/daily-report
   behind the normal CRM login (verifyToken).

   GET /api/daily-report/reps
       Reps with their active-FY KPI targets (one row per rep and target row,
       as KPI.REPS_SQL returns them), plus who is asking.
   GET /api/daily-report?rep=<reps.id>&from=YYYY-MM-DD&to=YYYY-MM-DD
       Read-only. The five report queries from shared/kpiCore.js (months,
       days, period, follow, stage), plus the saved targets and note.
       A user without "viewAll" only ever gets their own rep (forced here).
   PUT /api/daily-report/targets/:rep   { base:{…}, months:{'2026-12':{…}} }
   PUT /api/daily-report/note/:rep      { summary?, summaryFor?, note?, noteMode?, … }  (merged)
       Admins and managers only. Stored in admin_settings
       (category 'kpi_report', key 'targets:<rep>' / 'note:<rep>'), so no migration is needed.

   Email (admins and managers only; needs SMTP_* settings, see .env.example):
   POST   /api/daily-report/send            { rep, from, to, recipients[], cc[], subject?, summary?, note?, pngs?[3] }
   GET    /api/daily-report/schedules?rep=
   POST   /api/daily-report/schedules       { rep, freq: daily|weekly|monthly, day?, time:'HH:MM', recipients[], cc[] }
   DELETE /api/daily-report/schedules/:id
   POST   /api/daily-report/schedules/:id/test
       Schedules live in admin_settings key 'schedules' (a JSON list). startDailyReportScheduler()
       checks them every minute, in India time. Each run claims its day in key 'run:<id>' first,
       so two server processes never send the same email twice.
   ════════════════════════════════════════════════════════════════ */
import { Router } from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pool, { logAudit, auditCtx, todayIST, nowIST } from '../db.js';
import '../../shared/kpiCore.js';

const K = globalThis.KPI;
const router = Router();
const CAT = 'kpi_report';

class UserError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

async function whoIs(req) {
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
    id: u.id, name: u.name, role: u.role,
    viewAll: isAdmin || perms.viewAll === true,
    canEdit: isAdmin || u.role === 'manager',
    repId: u.linked_rep_id || u.rep_by_name || null,
  };
}

function sendError(res, err, where) {
  if (err instanceof UserError) return res.status(err.status).json({ error: err.message });
  console.error(where, err);
  res.status(500).json({ error: where.startsWith('PUT') ? 'Nothing was saved. Please try again.' : 'The report could not be loaded.' });
}

async function getDoc(key) {
  const [rows] = await pool.query('SELECT value FROM admin_settings WHERE category=? AND key_name=? LIMIT 1', [CAT, key]);
  if (!rows.length) return null;
  try { return JSON.parse(rows[0].value); } catch { return null; }
}
async function putDoc(key, doc, userId) {
  await pool.query(
    `INSERT INTO admin_settings (category, key_name, value, updated_by) VALUES (?,?,?,?)
     ON DUPLICATE KEY UPDATE value=VALUES(value), updated_by=VALUES(updated_by)`,
    [CAT, key, JSON.stringify(doc), userId || null]);
}
async function repExists(rep) {
  const [r] = await pool.query('SELECT id, name FROM reps WHERE id=? LIMIT 1', [rep]);
  return r[0] || null;
}

/* ── GET /reps ── */
router.get('/reps', async (req, res) => {
  try {
    const user = await whoIs(req);
    const [rows] = await pool.query(K.REPS_SQL);
    const reps = user.viewAll ? rows : rows.filter(r => r.id === user.repId);
    res.json({ reps, user: { name: user.name, role: user.role, viewAll: user.viewAll, canEdit: user.canEdit, repId: user.repId }, today: todayIST(),
      mail: { configured: mailConfigured(), from: mailConfigured() ? mailFrom() : null } });
  } catch (e) { sendError(res, e, 'GET /daily-report/reps'); }
});

/* ── GET / ── the report data ── */
router.get('/', async (req, res) => {
  try {
    const user = await whoIs(req);
    let rep = String(req.query.rep || '');
    let from = String(req.query.from || ''), to = String(req.query.to || '');
    if (!user.viewAll) {
      if (!user.repId) throw new UserError(403, 'Your login is not linked to a rep.');
      rep = user.repId;
    }
    if (!K.okId(rep)) throw new UserError(400, 'Pick a rep.');
    if (!K.okDate(from) || !K.okDate(to)) throw new UserError(400, 'Bad dates. Use YYYY-MM-DD.');
    if (from > to) [from, to] = [to, from];
    if ((K.pd(to) - K.pd(from)) / K.DAY > 400) throw new UserError(400, 'Pick a range of 400 days or less.');

    res.json({ rep, from, to, ...(await loadReport(rep, from, to)), readAt: new Date().toISOString() });
  } catch (e) { sendError(res, e, 'GET /daily-report'); }
});

async function loadReport(rep, from, to) {
  // Rep id and dates are validated by okId / okDate (inside sqls) before they reach the SQL text.
  const S = K.sqls(rep, from, to);
  const data = {};
  // One after another: small queries, and this keeps the shared pool free for the CRM.
  for (const k of ['months', 'days', 'period', 'follow', 'stage']) {
    const [rows] = await pool.query(S[k]);
    data[k] = rows;
  }
  const [targetsDoc, noteDoc] = await Promise.all([getDoc('targets:' + rep), getDoc('note:' + rep)]);
  return { data, targetsDoc, noteDoc };
}

/* ── PUT /targets/:rep ── */
const TKEYS = ['mtg', 'nw', 'calls', 'li'];
function cleanTargets(o) {
  const out = {};
  if (!o || typeof o !== 'object') return out;
  for (const k of TKEYS) {
    const v = o[k];
    if (v === undefined || v === null || v === '') continue;
    const n = Math.round(Number(v));
    if (!Number.isFinite(n) || n < 0 || n > 100000) throw new UserError(400, `Target ${k} must be a whole number from 0.`);
    out[k] = n;
  }
  return out;
}
router.put('/targets/:rep', async (req, res) => {
  try {
    const user = await whoIs(req);
    if (!user.canEdit) throw new UserError(403, 'Only admins and managers can change targets.');
    const rep = req.params.rep;
    const r = K.okId(rep) && await repExists(rep);
    if (!r) throw new UserError(404, 'Unknown rep.');
    const body = req.body || {};
    const doc = { rep, base: cleanTargets(body.base), months: {}, savedAt: new Date().toISOString(), savedBy: user.name };
    for (const [ym, v] of Object.entries(body.months || {})) {
      if (!/^\d{4}-\d{2}$/.test(ym)) continue;
      const t = cleanTargets(v);
      if (Object.keys(t).length) doc.months[ym] = t;
    }
    const before = await getDoc('targets:' + rep);
    await putDoc('targets:' + rep, doc, user.id);
    logAudit({ ...auditCtx(req), action: 'kpi_report.targets', tableName: 'admin_settings', recordId: rep, recordName: r.name, oldValue: before, newValue: doc });
    res.json(doc);
  } catch (e) { sendError(res, e, 'PUT /daily-report/targets'); }
});

/* ── PUT /note/:rep ── merges the fields given into the saved note ── */
const NOTE_KEYS = ['summary', 'summaryFor', 'summaryUsedAt', 'note', 'noteMode', 'noteUsedAt'];
router.put('/note/:rep', async (req, res) => {
  try {
    const user = await whoIs(req);
    if (!user.canEdit) throw new UserError(403, 'Only admins and managers can save the summary and note.');
    const rep = req.params.rep;
    const r = K.okId(rep) && await repExists(rep);
    if (!r) throw new UserError(404, 'Unknown rep.');
    const cur = (await getDoc('note:' + rep)) || {};
    const next = { ...cur, rep };
    const body = req.body || {};
    for (const k of NOTE_KEYS) {
      if (!(k in body)) continue;
      const v = body[k];
      if (v === null || v === '') { delete next[k]; continue; }
      const s = String(v).slice(0, 8000);
      if ((k === 'summaryFor' || k.endsWith('UsedAt')) && !K.okDate(s)) throw new UserError(400, `Bad date in ${k}.`);
      if (k === 'noteMode' && !['once', 'keep'].includes(s)) throw new UserError(400, 'noteMode must be once or keep.');
      next[k] = s;
    }
    if ('summary' in body) { if (next.summary) { next.summarySavedAt = new Date().toISOString(); next.summarySavedBy = user.name; } else { delete next.summaryFor; delete next.summaryUsedAt; delete next.summarySavedAt; delete next.summarySavedBy; } }
    if ('note' in body) { if (next.note) { next.noteSavedAt = new Date().toISOString(); next.noteSavedBy = user.name; } else { delete next.noteMode; delete next.noteUsedAt; delete next.noteSavedAt; delete next.noteSavedBy; } }
    await putDoc('note:' + rep, next, user.id);
    logAudit({ ...auditCtx(req), action: 'kpi_report.note', tableName: 'admin_settings', recordId: rep, recordName: r.name, newValue: next });
    res.json(next);
  } catch (e) { sendError(res, e, 'PUT /daily-report/note'); }
});

/* ═══════════════════════════ EMAIL ═══════════════════════════ */

const mailConfigured = () => !!(process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS);
const mailFrom = () => process.env.SMTP_FROM || process.env.SMTP_USER;
let transport = null;
async function getTransport() {
  if (!mailConfigured()) throw new UserError(400, 'Email is not set up on the server yet: set SMTP_HOST, SMTP_USER and SMTP_PASS.');
  if (transport) return transport;
  let nodemailer;
  try { nodemailer = (await import('nodemailer')).default; }
  catch { throw new UserError(500, 'The nodemailer package is missing on the server: run npm install.'); }
  const port = +(process.env.SMTP_PORT || 465);
  transport = nodemailer.createTransport({
    host: process.env.SMTP_HOST, port,
    secure: process.env.SMTP_SECURE ? process.env.SMTP_SECURE === 'true' : port === 465,
    auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
  });
  return transport;
}

/* Charts as PNG on the server, for scheduled emails. Optional: without @resvg/resvg-js they are left out.
   The font ships with the CRM (server/fonts): hosting servers often have no fonts, and text then draws as boxes. */
const FONT_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'fonts');
const FONT_FILES = ['DejaVuSans.ttf', 'DejaVuSans-Bold.ttf'].map(f => path.join(FONT_DIR, f)).filter(f => fs.existsSync(f));
let Resvg;
async function renderPng(svg, w) {
  if (Resvg === undefined) { try { ({ Resvg } = await import('@resvg/resvg-js')); } catch { Resvg = null; } }
  if (!Resvg) return null;
  try {
    // Every font name in the chart (Arial, Liberation Sans, sans-serif…) falls back to the bundled DejaVu Sans.
    const font = { fontFiles: FONT_FILES, loadSystemFonts: !FONT_FILES.length, defaultFontFamily: 'DejaVu Sans', sansSerifFamily: 'DejaVu Sans' };
    return Buffer.from(new Resvg(svg, { fitTo: { mode: 'width', value: w * 2 }, background: '#ffffff', font }).render().asPng());
  } catch (e) { console.error('Daily report chart:', e.message); return null; }
}

const MAILRX = /^[^\s@,;<>"]+@[^\s@,;<>"]+\.[^\s@,;<>"]+$/;
function cleanMails(list, what, need) {
  const a = (Array.isArray(list) ? list : String(list || '').split(/[,;\s]+/)).map(x => String(x).trim()).filter(Boolean);
  const bad = a.filter(x => !MAILRX.test(x));
  if (bad.length) throw new UserError(400, `Check these addresses in ${what}: ${bad.join(', ')}`);
  if (need && !a.length) throw new UserError(400, `Add at least one address in ${what}.`);
  if (a.length > 20) throw new UserError(400, `At most 20 addresses in ${what}.`);
  return [...new Set(a)];
}

async function repRowOf(rep) {
  const [rows] = await pool.query(K.REPS_SQL);
  return rows.find(r => r.id === rep && r.k_rep) || rows.find(r => r.id === rep) || null;
}

/* Build and send one report email. summary / note: text to use instead of the saved ones (Send now). */
async function sendReport({ rep, from, to, kind, recipients, cc, subject, summary, note, pngs }) {
  const rr = await repRowOf(rep);
  if (!rr) throw new UserError(404, 'Unknown rep.');
  const R = await loadReport(rep, from, to);
  const m = K.buildModel({ data: R.data, rep, repRow: rr, from, to, targetsDoc: R.targetsDoc });
  const top = K.rankFollowups(R.data.follow, to), stage = K.rankStage(R.data.stage, to);
  const auto = K.autoSummary(m, top, stage, rr.name);
  const nf = K.noteFor(R.noteDoc, to);
  const sum = (summary != null && String(summary).trim()) ? String(summary).slice(0, 8000) : (nf.edited || auto);
  const noteTxt = note !== undefined ? (String(note || '').trim().slice(0, 8000) || null) : nf.note;

  const attachments = [], imgs = [];
  const charts = K.mailCharts(m);
  for (let i = 0; i < charts.length; i++) {
    const c = charts[i];
    const given = pngs && typeof pngs[i] === 'string' && pngs[i].length < 4e6 && /^[A-Za-z0-9+/=]+$/.test(pngs[i]) ? Buffer.from(pngs[i], 'base64') : null;
    const png = given && given.slice(1, 4).toString() === 'PNG' ? given : await renderPng(c.svg, c.w);
    if (png) { imgs.push(`cid:att${i}@kpi`); attachments.push({ filename: c.name, content: png, contentType: 'image/png', cid: `att${i}@kpi` }); }
    else imgs.push(null);
  }
  const mail = K.emailHTML({ m, repName: rr.name, top, stage, summary: sum, summaryEdited: sum.trim() !== auto.trim(), note: noteTxt, imgs });
  const subj = (subject && String(subject).trim().slice(0, 200)) || K.subjectFor(kind, m, rr.name);
  const t = await getTransport();
  await t.sendMail({ from: mailFrom(), to: recipients, cc: cc && cc.length ? cc : undefined, subject: subj, html: mail.html, text: mail.text, attachments });

  // A saved summary goes out once; a "next email only" note too.
  const patch = {};
  if (nf.edited && sum === nf.edited) patch.summaryUsedAt = todayIST();
  if (noteTxt && R.noteDoc?.noteMode === 'once' && !R.noteDoc?.noteUsedAt && noteTxt === String(R.noteDoc.note).trim()) patch.noteUsedAt = todayIST();
  if (Object.keys(patch).length) await putDoc('note:' + rep, { ...(R.noteDoc || {}), ...patch }, null);
  return { subject: subj, repName: rr.name, charts: attachments.length };
}

router.post('/send', async (req, res) => {
  try {
    const user = await whoIs(req);
    if (!user.canEdit) throw new UserError(403, 'Only admins and managers can email reports.');
    const b = req.body || {};
    const rep = String(b.rep || ''), from = String(b.from || ''), to = String(b.to || '');
    if (!K.okId(rep) || !K.okDate(from) || !K.okDate(to) || from > to) throw new UserError(400, 'Bad rep or dates.');
    const recipients = cleanMails(b.recipients, 'To', true), cc = cleanMails(b.cc, 'Copy to', false);
    if (b.origin && !process.env.CRM_URL && /^https?:\/\/[^\s/]+$/.test(b.origin)) K.setPageBase(b.origin);
    const out = await sendReport({ rep, from, to, kind: from === to ? 'daily' : 'range', recipients, cc, subject: b.subject, summary: b.summary, note: b.note, pngs: b.pngs });
    logAudit({ ...auditCtx(req), action: 'kpi_report.email', tableName: 'admin_settings', recordId: rep, recordName: out.repName, newValue: { from, to, recipients, cc, subject: out.subject } });
    res.json({ ok: true, ...out, recipients });
  } catch (e) { mailError(res, e, 'POST /daily-report/send'); }
});

function mailError(res, e, where) {
  if (e instanceof UserError) return res.status(e.status).json({ error: e.message });
  console.error(where, e);
  res.status(502).json({ error: 'The email could not be sent: ' + String(e.message || e).slice(0, 200) });
}

/* ── schedules ── */
const DOW = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const getSchedules = async () => (await getDoc('schedules')) || [];
const describe = s => s.freq === 'daily' ? `Daily, Monday to Friday, ${s.time} India time`
  : s.freq === 'weekly' ? `Weekly, ${DOW[s.day]}s at ${s.time} India time` : `Monthly, on day ${s.day} at ${s.time} India time`;

router.get('/schedules', async (req, res) => {
  try {
    const user = await whoIs(req);
    if (!user.canEdit) throw new UserError(403, 'Only admins and managers can see schedules.');
    const rep = String(req.query.rep || '');
    const list = (await getSchedules()).filter(s => !rep || s.rep === rep);
    const [runs] = await pool.query("SELECT key_name, value FROM admin_settings WHERE category=? AND key_name LIKE 'result:%'", [CAT]);
    const last = Object.fromEntries(runs.map(r => { try { return [r.key_name.slice(7), JSON.parse(r.value)]; } catch { return [r.key_name.slice(7), null]; } }));
    res.json({ schedules: list.map(s => ({ ...s, text: describe(s), last: last[s.id] || null })), mail: { configured: mailConfigured(), from: mailConfigured() ? mailFrom() : null } });
  } catch (e) { sendError(res, e, 'GET /daily-report/schedules'); }
});

router.post('/schedules', async (req, res) => {
  try {
    const user = await whoIs(req);
    if (!user.canEdit) throw new UserError(403, 'Only admins and managers can schedule reports.');
    const b = req.body || {};
    const rep = String(b.rep || '');
    const rr = K.okId(rep) && await repExists(rep);
    if (!rr) throw new UserError(404, 'Unknown rep.');
    const freq = String(b.freq || '');
    if (!['daily', 'weekly', 'monthly'].includes(freq)) throw new UserError(400, 'How often must be daily, weekly or monthly.');
    const time = String(b.time || '');
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) throw new UserError(400, 'Pick a time.');
    const day = freq === 'weekly' ? Math.round(+b.day) : freq === 'monthly' ? Math.round(+b.day) : null;
    if (freq === 'weekly' && !(day >= 1 && day <= 5)) throw new UserError(400, 'Pick a weekday.');
    if (freq === 'monthly' && !(day >= 1 && day <= 28)) throw new UserError(400, 'Pick a day from 1 to 28.');
    const s = { id: 's' + Date.now().toString(36), rep, repName: rr.name, freq, day, time,
      recipients: cleanMails(b.recipients, 'To', true), cc: cleanMails(b.cc, 'Copy to', false),
      createdBy: user.name, createdAt: nowIST() };
    const list = await getSchedules();
    if (list.length >= 50) throw new UserError(400, 'There are already 50 schedules: stop some first.');
    await putDoc('schedules', [...list, s], user.id);
    // Created after today's send time: start tomorrow, not straight away.
    if (nowIST().slice(11, 16) >= time) await claimRun(s.id, todayIST());
    logAudit({ ...auditCtx(req), action: 'kpi_report.schedule.create', tableName: 'admin_settings', recordId: rep, recordName: rr.name, newValue: s });
    res.json({ ...s, text: describe(s) });
  } catch (e) { sendError(res, e, 'PUT /daily-report/schedules'); }
});

router.delete('/schedules/:id', async (req, res) => {
  try {
    const user = await whoIs(req);
    if (!user.canEdit) throw new UserError(403, 'Only admins and managers can stop schedules.');
    const list = await getSchedules(), s = list.find(x => x.id === req.params.id);
    if (!s) throw new UserError(404, 'That schedule is already gone.');
    await putDoc('schedules', list.filter(x => x.id !== s.id), user.id);
    await pool.query("DELETE FROM admin_settings WHERE category=? AND key_name IN (?, ?)", [CAT, 'run:' + s.id, 'result:' + s.id]);
    logAudit({ ...auditCtx(req), action: 'kpi_report.schedule.delete', tableName: 'admin_settings', recordId: s.rep, recordName: s.repName, oldValue: s });
    res.json({ ok: true });
  } catch (e) { sendError(res, e, 'PUT /daily-report/schedules'); }
});

router.post('/schedules/:id/test', async (req, res) => {
  try {
    const user = await whoIs(req);
    if (!user.canEdit) throw new UserError(403, 'Only admins and managers can send reports.');
    const s = (await getSchedules()).find(x => x.id === req.params.id);
    if (!s) throw new UserError(404, 'That schedule is gone.');
    if (req.body?.origin && !process.env.CRM_URL && /^https?:\/\/[^\s/]+$/.test(req.body.origin)) K.setPageBase(req.body.origin);
    res.json({ ok: true, ...(await runSchedule(s, todayIST(), true)) });
  } catch (e) { mailError(res, e, 'POST /daily-report/schedules/test'); }
});

/* Claim a schedule's run for a day. Returns true only for the one process that claims it. */
async function claimRun(id, day) {
  await pool.query('INSERT IGNORE INTO admin_settings (category, key_name, value) VALUES (?,?,?)', [CAT, 'run:' + id, '']);
  const [r] = await pool.query('UPDATE admin_settings SET value=? WHERE category=? AND key_name=? AND value<>?', [day, CAT, 'run:' + id, day]);
  return r.affectedRows === 1;
}

async function runSchedule(s, today, test) {
  const [F, D] = K.periodFor(s.freq, K.pd(today));
  const from = K.ymd(F), to = K.ymd(D);
  try {
    const out = await sendReport({ rep: s.rep, from, to, kind: s.freq, recipients: s.recipients, cc: s.cc });
    await putDoc('result:' + s.id, { at: nowIST(), ok: true, test: !!test, from, to, charts: out.charts }, null);
    logAudit({ userName: 'scheduler', userRole: 'system', action: test ? 'kpi_report.schedule.test' : 'kpi_report.schedule.sent', tableName: 'admin_settings', recordId: s.rep, recordName: s.repName, newValue: { id: s.id, from, to, recipients: s.recipients } });
    return { from, to, subject: out.subject, charts: out.charts };
  } catch (e) {
    await putDoc('result:' + s.id, { at: nowIST(), ok: false, test: !!test, from, to, error: String(e.message || e).slice(0, 300) }, null).catch(() => {});
    throw e;
  }
}

function isDue(s, today, hhmm) {
  if (hhmm < s.time) return false;
  const d = K.pd(today), dow = d.getUTCDay();
  if (s.freq === 'daily') return K.isWork(d);
  if (s.freq === 'weekly') return dow === +s.day;
  return d.getUTCDate() === +s.day;
}

let schedTimer = null, schedBusy = false;
export function startDailyReportScheduler() {
  if (schedTimer || process.env.KPI_SCHEDULER === 'off') return;
  const tick = async () => {
    if (schedBusy || !mailConfigured()) return;
    schedBusy = true;
    try {
      const now = nowIST(), today = now.slice(0, 10), hhmm = now.slice(11, 16);
      for (const s of await getSchedules()) {
        if (!isDue(s, today, hhmm)) continue;
        if (!(await claimRun(s.id, today))) continue;
        try { await runSchedule(s, today, false); console.log(`Daily report sent: ${s.repName} (${s.id})`); }
        catch (e) { console.error(`Daily report schedule ${s.id} failed:`, e.message); }
      }
    } catch (e) { console.error('Daily report scheduler:', e.message); }
    finally { schedBusy = false; }
  };
  schedTimer = setInterval(tick, 60000);
  setTimeout(tick, 15000);
}

export default router;
