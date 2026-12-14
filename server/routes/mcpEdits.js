// ════════════════════════════════════════════════════════════════
//  Edit actions for the Claude connector (see mcp.js).
//
//  Each action changes ONE record and does what the CRM's own
//  screens do for the same change (routes/firms.js, calls.js,
//  reminders.js), so records look the same as ones made in the app.
//  • No deletes, no bulk changes, no free-form SQL writes.
//  • Values are checked (stages, outcomes, rep names, dates).
//  • Every change goes to audit_log as user "Claude connector",
//    with the old and new values, so it can be checked or undone.
//  • Turn all edits off with the env var MCP_READ_ONLY=1.
// ════════════════════════════════════════════════════════════════
import crypto from 'crypto';
import { z } from 'zod';
import pool, { logAudit, nowIST, todayIST } from '../db.js';

const WHO = { userName: 'Claude connector', userRole: 'manager' };

const STAGES = ['Lead', 'Suspect', 'Proposal', 'Win', 'Lost'];
const CALL_TYPES = ['call', 'followup', 'linkedin', 'email', 'meeting'];
const OUTCOMES = ['mtg', 'cb', 'in', 'na', 'gk', 'ni', 'vm', 'em', 'dm'];
const REMINDER_TYPES = ['follow-up', 'meeting', 'task', 'linkedin', 'proposal'];

const id36 = z.string().min(1).max(36);
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');
const dateOrClear = z.union([date, z.literal('')]);
const txt = (n) => z.string().max(n);

const ok = (text) => ({ content: [{ type: 'text', text }] });
const fail = (text) => ({ isError: true, content: [{ type: 'text', text }] });

class UserError extends Error {}

function realDate(s) {
  if (!s) return true;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}
function checkDates(obj) {
  for (const [k, v] of Object.entries(obj)) {
    if (v && !realDate(v)) throw new UserError(`${k} "${v}" is not a real date (use YYYY-MM-DD).`);
  }
}

async function findRep(conn, name) {
  if (name === undefined || name === null) return undefined;
  if (name === '') return { id: null, name: null };
  const [rows] = await conn.query('SELECT id, name FROM reps WHERE LOWER(name) = LOWER(?)', [name.trim()]);
  if (rows.length) return rows[0];
  const [all] = await conn.query('SELECT name, status FROM reps ORDER BY name');
  throw new UserError(`No rep called "${name}". Reps: ${all.map(r => `${r.name} (${r.status})`).join(', ')}.`);
}

async function findFirm(conn, firmId) {
  const [rows] = await conn.query('SELECT * FROM firms WHERE id = ?', [firmId]);
  if (!rows.length) throw new UserError(`No firm with id "${firmId}". Look the firm up with run_query first and use its id.`);
  return rows[0];
}

/** Runs fn in a transaction; turns UserError into a friendly tool error. */
async function inTransaction(fn) {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const result = await fn(conn);
    await conn.commit();
    return result;
  } catch (e) {
    await conn.rollback().catch(() => {});
    if (e instanceof UserError) return fail(e.message);
    if (e.errno === 1054) return fail(`The live database is missing a column this needs (${e.message}). Nothing was changed.`);
    console.error('MCP edit error:', e);
    return fail(`Nothing was changed — database error: ${e.message}`);
  } finally {
    conn.release();
  }
}

const EDIT_NOTE = 'Before calling this, tell the user exactly what will change and get a clear yes. ' +
  'Look up ids with run_query first. Changes one record only. ' +
  'If the data comes from an uploaded sheet, CSV or list, run check_sheet first and resolve every problem it reports with the user; never guess missing or mismatched values.';

export function registerEditTools(server) {
  /* ───── add_firm ───── */
  server.registerTool('add_firm', {
    title: 'Add a firm',
    description: `Adds a new firm to the CRM (Firms DB), optionally with its main contact. Refuses if a firm with the same name already exists unless allow_duplicate is true. ${EDIT_NOTE}`,
    inputSchema: {
      name: txt(200).min(1),
      city: txt(100).optional(), region: txt(100).optional(), size: txt(30).optional(),
      staff_count: z.number().int().min(0).max(65000).optional(),
      website: txt(300).optional(), linkedin: txt(300).optional(), main_phone: txt(30).optional(),
      software: txt(100).optional(), source: txt(100).optional(),
      stage: z.enum(STAGES).optional().describe('Default Lead'),
      assigned_rep: txt(100).optional().describe('Rep name, e.g. Sadichha'),
      pricing_model: txt(50).optional(), service_interest: txt(100).optional(),
      follow_up: date.optional(), notes: txt(5000).optional(),
      contact: z.object({
        name: txt(150).min(1), title: txt(150).optional(), phone: txt(30).optional(),
        email: txt(200).optional(), linkedin: txt(300).optional(),
      }).optional().describe('Main (primary) contact'),
      allow_duplicate: z.boolean().optional(),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }, async (a) => inTransaction(async (conn) => {
    checkDates({ follow_up: a.follow_up });
    const name = a.name.trim();
    if (!a.allow_duplicate) {
      const [dupes] = await conn.query('SELECT id, name, city, stage FROM firms WHERE LOWER(TRIM(name)) = LOWER(?) LIMIT 5', [name]);
      if (dupes.length) throw new UserError(`A firm with this name already exists: ${JSON.stringify(dupes)}. Nothing was added. Ask the user; call again with allow_duplicate: true only if they confirm it is a different firm.`);
    }
    const rep = await findRep(conn, a.assigned_rep);
    const id = crypto.randomUUID();
    await conn.query(
      `INSERT INTO firms
        (id,name,ch_number,city,region,size,staff_count,website,linkedin,main_phone,
         software,source,stage,assigned_rep_id,pricing_model,service_interest,
         win_amount,last_contact,follow_up,notes,added_by,added_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [id, name, null, a.city || null, a.region || null, a.size || null,
       a.staff_count ?? null, a.website || null, a.linkedin || null, a.main_phone || null,
       a.software || null, a.source || null, a.stage || 'Lead', rep?.id ?? null,
       a.pricing_model || null, a.service_interest || null, 0, null, a.follow_up || null,
       a.notes || null, WHO.userName, todayIST()]
    );
    if (a.contact) {
      const c = a.contact;
      await conn.query(
        `INSERT INTO firm_contacts (id,firm_id,name,title,phone,email,linkedin,notes,is_primary)
         VALUES (?,?,?,?,?,?,?,?,1)`,
        [crypto.randomUUID(), id, c.name, c.title || null, c.phone || null, c.email || null, c.linkedin || null, null]
      );
    }
    await logAudit({ ...WHO, action: 'firm.created', tableName: 'firms', recordId: id, recordName: name,
      newValue: { ...a, allow_duplicate: undefined, assigned_rep: rep?.name ?? undefined } });
    return ok(`Added firm "${name}" (id ${id}) as ${a.stage || 'Lead'}${rep?.name ? `, assigned to ${rep.name}` : ''}${a.contact ? `, with contact ${a.contact.name}` : ''}.`);
  }));

  /* ───── update_firm ───── */
  const FIRM_FIELDS = {
    name: txt(200).min(1), city: txt(100), region: txt(100), size: txt(30),
    staff_count: z.number().int().min(0).max(65000), website: txt(300), linkedin: txt(300),
    main_phone: txt(30), software: txt(100), source: txt(100), stage: z.enum(STAGES),
    pricing_model: txt(50), service_interest: txt(100), win_amount: z.number().min(0).max(99999999),
    follow_up: dateOrClear, last_contact: dateOrClear, notes: txt(5000),
  };
  const optional = Object.fromEntries(Object.entries(FIRM_FIELDS).map(([k, s]) => [k, s.optional()]));

  server.registerTool('update_firm', {
    title: 'Update a firm',
    description: 'Changes fields of ONE firm: stage, win_amount, follow_up / last_contact dates, assigned rep, good-lead star, notes or details. ' +
      'Only the fields you pass are changed. Pass "" to clear a text field or date. ' +
      '"notes" REPLACES all notes; use add_note to add a dated line and keep the old notes. ' + EDIT_NOTE,
    inputSchema: {
      firm_id: id36,
      ...optional,
      assigned_rep: txt(100).optional().describe('Rep name, or "" to unassign'),
      good_lead: z.boolean().optional().describe('The ★ good-lead flag'),
      add_note: txt(2000).optional().describe('Adds a dated line to the end of the notes'),
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  }, async (a) => inTransaction(async (conn) => {
    checkDates({ follow_up: a.follow_up, last_contact: a.last_contact });
    const firm = await findFirm(conn, a.firm_id);
    const sets = [], params = [], before = {}, after = {};

    for (const key of Object.keys(FIRM_FIELDS)) {
      if (a[key] === undefined) continue;
      let v = a[key];
      if (v === '' && key !== 'notes') v = null;
      if (key === 'name' && !String(v).trim()) throw new UserError('Firm name cannot be empty.');
      sets.push(`${key} = ?`); params.push(v);
      before[key] = firm[key] ?? null; after[key] = v;
    }
    if (a.assigned_rep !== undefined) {
      const rep = await findRep(conn, a.assigned_rep);
      sets.push('assigned_rep_id = ?'); params.push(rep.id);
      before.assigned_rep_id = firm.assigned_rep_id; after.assigned_rep = rep.name;
    }
    if (a.good_lead !== undefined) {
      sets.push('good_lead = ?'); params.push(a.good_lead ? 1 : 0);
      before.good_lead = firm.good_lead; after.good_lead = a.good_lead ? 1 : 0;
    }
    if (a.add_note) {
      const line = `[${todayIST()} via Claude] ${a.add_note.trim()}`;
      sets.push("notes = CONCAT_WS('\\n', NULLIF(notes, ''), ?)"); params.push(line);
      before.notes = firm.notes ?? null; after.add_note = line;
    }
    if (!sets.length) throw new UserError('Nothing to change — pass at least one field.');

    sets.push('updated_at = NOW()');
    await conn.query(`UPDATE firms SET ${sets.join(', ')} WHERE id = ?`, [...params, a.firm_id]);
    const action = Object.keys(after).length === 1 && after.stage ? 'firm.stage_changed' : 'firm.updated';
    await logAudit({ ...WHO, action, tableName: 'firms', recordId: a.firm_id, recordName: firm.name, oldValue: before, newValue: after });
    const changes = Object.entries(after).map(([k, v]) => `${k}: ${JSON.stringify(before[k] ?? before[`${k}_id`] ?? null)} → ${JSON.stringify(v)}`);
    return ok(`Updated "${firm.name}":\n${changes.join('\n')}`);
  }));

  /* ───── add_contact ───── */
  server.registerTool('add_contact', {
    title: 'Add a contact to a firm',
    description: `Adds a person to an existing firm. is_primary: true makes them the main contact shown in Firms DB. ${EDIT_NOTE}`,
    inputSchema: {
      firm_id: id36, name: txt(150).min(1), title: txt(150).optional(), phone: txt(30).optional(),
      email: txt(200).optional(), linkedin: txt(300).optional(), notes: txt(2000).optional(),
      is_primary: z.boolean().optional(),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }, async (a) => inTransaction(async (conn) => {
    const firm = await findFirm(conn, a.firm_id);
    const [existing] = await conn.query('SELECT COUNT(*) AS n FROM firm_contacts WHERE firm_id = ?', [a.firm_id]);
    const primary = a.is_primary || existing[0].n === 0;
    if (primary) await conn.query('UPDATE firm_contacts SET is_primary = 0 WHERE firm_id = ?', [a.firm_id]);
    const id = crypto.randomUUID();
    await conn.query(
      `INSERT INTO firm_contacts (id,firm_id,name,title,phone,email,linkedin,notes,is_primary)
       VALUES (?,?,?,?,?,?,?,?,?)`,
      [id, a.firm_id, a.name, a.title || null, a.phone || null, a.email || null, a.linkedin || null, a.notes || null, primary ? 1 : 0]
    );
    await logAudit({ ...WHO, action: 'firm.contact_added', tableName: 'firm_contacts', recordId: id, recordName: `${a.name} @ ${firm.name}`, newValue: a });
    return ok(`Added ${a.name} to "${firm.name}"${primary ? ' as the main contact' : ''}.`);
  }));

  /* ───── log_activity ───── */
  server.registerTool('log_activity', {
    title: 'Log a call / activity',
    description: 'Logs a call, follow-up, LinkedIn message, email or meeting for a firm — same as Call Tracker. ' +
      'Also sets the firm\'s last contact to today, and its follow-up date / stage if given. ' +
      `Outcomes: mtg=Meeting set, cb=Callback, in=Interested, na=No answer, gk=Gatekeeper, ni=Not interested, vm=Voicemail, em=Email, dm=Decision maker. ${EDIT_NOTE}`,
    inputSchema: {
      firm_id: id36,
      rep: txt(100).min(1).describe('Rep who made the activity'),
      type: z.enum(CALL_TYPES),
      outcome: z.enum(OUTCOMES),
      contact_name: txt(150).optional(),
      notes: txt(5000).optional(),
      follow_up_date: date.optional(),
      meeting_date: date.optional(),
      new_stage: z.enum(STAGES).optional().describe('Also move the firm to this stage'),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }, async (a) => inTransaction(async (conn) => {
    checkDates({ follow_up_date: a.follow_up_date, meeting_date: a.meeting_date });
    const firm = await findFirm(conn, a.firm_id);
    const rep = await findRep(conn, a.rep);
    const id = crypto.randomUUID();
    const stage = a.new_stage || firm.stage || null;
    await conn.query(
      `INSERT INTO calls
        (id,rep_id,firm_id,firm_name,contact_name,rep_name,type,outcome,
         stage_at_time,notes,follow_up_date,meeting_date,logged_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [id, rep.id, a.firm_id, firm.name, a.contact_name || null, rep.name, a.type, a.outcome,
       stage, a.notes || null, a.follow_up_date || null, a.meeting_date || null, nowIST()]
    );
    const sets = ['last_contact = CURDATE()'], params = [];
    if (a.new_stage) { sets.push('stage = ?'); params.push(a.new_stage); }
    if (a.follow_up_date) { sets.push('follow_up = ?'); params.push(a.follow_up_date); }
    await conn.query(`UPDATE firms SET ${sets.join(', ')} WHERE id = ?`, [...params, a.firm_id]);
    await logAudit({ ...WHO, action: 'call.logged', tableName: 'calls', recordId: id, recordName: `${rep.name} → ${firm.name}`,
      oldValue: { stage: firm.stage, follow_up: firm.follow_up, last_contact: firm.last_contact },
      newValue: { type: a.type, outcome: a.outcome, firm: firm.name, rep: rep.name, new_stage: a.new_stage, follow_up_date: a.follow_up_date } });
    return ok(`Logged ${a.type} (${a.outcome}) by ${rep.name} for "${firm.name}"` +
      `${a.new_stage ? `; stage ${firm.stage} → ${a.new_stage}` : ''}${a.follow_up_date ? `; follow-up ${a.follow_up_date}` : ''}.`);
  }));

  /* ───── add_reminder ───── */
  server.registerTool('add_reminder', {
    title: 'Add a reminder / task',
    description: `Creates a follow-up, meeting, task, LinkedIn or proposal reminder for a rep, optionally linked to a firm. ${EDIT_NOTE}`,
    inputSchema: {
      rep: txt(100).min(1),
      title: txt(300).min(1),
      due_date: date,
      due_time: z.string().regex(/^\d{2}:\d{2}$/, 'Use HH:MM (24h, India time)').optional(),
      type: z.enum(REMINDER_TYPES).optional().describe('Default follow-up'),
      firm_id: id36.optional(),
      notes: txt(2000).optional(),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }, async (a) => inTransaction(async (conn) => {
    checkDates({ due_date: a.due_date });
    const rep = await findRep(conn, a.rep);
    const firm = a.firm_id ? await findFirm(conn, a.firm_id) : null;
    const id = crypto.randomUUID();
    await conn.query(
      `INSERT INTO reminders
        (id,rep_id,firm_id,call_id,type,title,notes,due_date,due_time,done,created_from,created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
      [id, rep.id, firm?.id ?? null, null, a.type || 'follow-up', a.title, a.notes || null,
       a.due_date, a.due_time || null, 0, 'claude', nowIST()]
    );
    await logAudit({ ...WHO, action: 'reminder.created', tableName: 'reminders', recordId: id, recordName: a.title, newValue: { ...a, rep: rep.name } });
    return ok(`Added ${a.type || 'follow-up'} reminder "${a.title}" for ${rep.name} on ${a.due_date}${a.due_time ? ` ${a.due_time}` : ''}${firm ? ` (${firm.name})` : ''}.`);
  }));

  /* ───── complete_reminder ───── */
  server.registerTool('complete_reminder', {
    title: 'Mark a reminder done (or not done)',
    description: `Marks ONE reminder as done (done: true, the default) or re-opens it (done: false). ${EDIT_NOTE}`,
    inputSchema: { reminder_id: id36, done: z.boolean().optional() },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async (a) => inTransaction(async (conn) => {
    const done = a.done !== false;
    const [rows] = await conn.query('SELECT id, title, done FROM reminders WHERE id = ? FOR UPDATE', [a.reminder_id]);
    if (!rows.length) throw new UserError(`No reminder with id "${a.reminder_id}". Look it up with run_query first.`);
    const r = rows[0];
    if (Number(r.done) === (done ? 1 : 0)) return ok(`"${r.title}" is already ${done ? 'done' : 'open'} — nothing changed.`);
    await conn.query(
      `UPDATE reminders SET done = ?, done_at = ${done ? 'NOW()' : 'NULL'}, updated_at = NOW() WHERE id = ?`,
      [done ? 1 : 0, a.reminder_id]
    );
    // Add to the reminder's history (if the All Calls migration has been run).
    try {
      const [h] = await conn.query('SELECT history FROM reminders WHERE id = ?', [a.reminder_id]);
      let list = [];
      try { list = JSON.parse(h[0].history || '[]'); if (!Array.isArray(list)) list = []; } catch { list = []; }
      list.push({ at: nowIST(), by: WHO.userName, text: done ? 'Marked done' : 'Re-opened' });
      await conn.query('UPDATE reminders SET history = ? WHERE id = ?', [JSON.stringify(list.slice(-100)), a.reminder_id]);
    } catch (e) { if (e.errno !== 1054) throw e; }
    await logAudit({ ...WHO, action: 'reminder.toggled', tableName: 'reminders', recordId: a.reminder_id, recordName: r.title,
      oldValue: { done: Number(r.done) }, newValue: { done: done ? 1 : 0 } });
    return ok(`"${r.title}" is now ${done ? 'done' : 'open again'}.`);
  }));
}

export const EDIT_GUIDE = `
EDITING (one record at a time; nothing can be deleted)
• add_firm, update_firm (stage, win amount, dates, rep, ★ good lead, notes, details), add_contact,
  log_activity (same as Call Tracker), add_reminder, complete_reminder.
• Always find the record's id with run_query first, say exactly what will change, and get the user's OK.
• Uploaded sheets / lists: run check_sheet first. If anything is missing, invalid or doesn't match the CRM,
  explain each case and ask for corrected data (CRM Upload template format) — never change data from a sheet directly.
• Every change is recorded in audit_log as "Claude connector" with old and new values.
• run_query itself stays read-only.`;
