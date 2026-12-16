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
   ════════════════════════════════════════════════════════════════ */
import { Router } from 'express';
import pool, { logAudit, auditCtx, todayIST } from '../db.js';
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
    res.json({ reps, user: { name: user.name, role: user.role, viewAll: user.viewAll, canEdit: user.canEdit, repId: user.repId }, today: todayIST() });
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

    // Rep id and dates are validated by okId / okDate before they reach the SQL text.
    const S = K.sqls(rep, from, to);
    const data = {};
    // One after another: small queries, and this keeps the shared pool free for the CRM.
    for (const k of ['months', 'days', 'period', 'follow', 'stage']) {
      const [rows] = await pool.query(S[k]);
      data[k] = rows;
    }
    const [targetsDoc, noteDoc] = await Promise.all([getDoc('targets:' + rep), getDoc('note:' + rep)]);
    res.json({ rep, from, to, data, targetsDoc, noteDoc, readAt: new Date().toISOString() });
  } catch (e) { sendError(res, e, 'GET /daily-report'); }
});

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

export default router;
