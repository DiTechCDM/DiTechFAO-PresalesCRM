// ════════════════════════════════════════════════════════════════
//  MCP connector — lets Claude (claude.ai → Settings → Connectors)
//  answer questions from the CRM database.
//
//  URL:   https://<crm-domain>/mcp/<MCP_SECRET>
//  Safety:
//   • Disabled unless MCP_SECRET (32+ chars) is set.
//   • READ-ONLY: every query runs inside START TRANSACTION READ ONLY
//     and is rolled back — MySQL itself refuses any write.
//   • Only single SELECT / WITH statements; no comments, no file or
//     lock functions; users / audit_log / admin_settings / system
//     schemas are blocked; max 500 rows; 15 s timeout.
//   • Every query is written to audit_log as 'mcp.query'.
//   • Edit actions (add/update one record, no deletes) live in
//     mcpEdits.js. Set MCP_READ_ONLY=1 to switch them all off.
//     run_query itself always stays read-only.
//  Optional: set MCP_DB_USER / MCP_DB_PASSWORD to a MySQL user that
//  only has SELECT rights, for a second layer of protection.
// ════════════════════════════════════════════════════════════════
import crypto from 'crypto';
import mysql from 'mysql2/promise';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import mainPool, { nowIST } from '../db.js';
import { registerEditTools, EDIT_GUIDE } from './mcpEdits.js';
import { registerSheetCheck } from './mcpSheet.js';

// Sent to Claude when it connects: how to behave with this CRM.
const SERVER_INSTRUCTIONS = `DiTech FAO presales CRM. Call describe_crm before writing queries.
Rules for changing data:
1. Never change the CRM straight from an uploaded sheet, CSV, list or pasted table. First run check_sheet on its rows, then show the user what is new, what already exists, what differs and what is wrong.
2. If data is missing, invalid or does not match the CRM (unknown rep, wrong stage, bad date, likely duplicate, conflicting details), do not guess or fix it silently. Explain each case and ask the user to send corrected data in the CRM format, or to tell you exactly what to do.
3. Before every change, say exactly what will change (firm, field, old → new) and wait for a clear yes. Change one record per action.
4. Nothing can be deleted through this connector; for deletes or bulk changes, point the user to the CRM itself.`;

// Edit actions are on unless MCP_READ_ONLY=1 (or true/yes) is set.
const EDITS_ON = !/^(1|true|yes)$/i.test(process.env.MCP_READ_ONLY || '');

const MAX_ROWS = 500;
const TIMEOUT_MS = 15000;

// Tables Claude may read (plus the vw_* views below).
const ALLOWED_TABLES = [
  'firms', 'firm_contacts', 'calls', 'reminders', 'reps',
  'kpi_targets', 'financial_years', 'work_queue_actions',
];
const ALLOWED_VIEWS = ['vw_pipeline', 'vw_daily_kpis', 'vw_overdue_reminders'];

// Words that must never appear in a query.
const BLOCKED_WORDS = [
  // private tables / columns
  'users', 'audit_log', 'admin_settings', 'password_hash',
  // system schemas
  'information_schema', 'mysql', 'performance_schema', 'sys',
  // anything that writes, locks, reads files or stalls the server
  // ('call' and 'replace' are left out on purpose: calls.type = 'call' and
  //  REPLACE() are normal in SELECTs, and CALL can't follow SELECT anyway.)
  'insert', 'update', 'delete', 'drop', 'alter', 'create', 'truncate',
  'grant', 'revoke', 'rename', 'handler', 'load', 'load_file', 'outfile',
  'dumpfile', 'into', 'lock', 'unlock', 'sleep', 'benchmark', 'get_lock',
  'release_lock', 'set', 'execute', 'prepare', 'deallocate',
];
const BLOCKED_RE = new RegExp(`\\b(${BLOCKED_WORDS.join('|')})\\b`, 'i');

// Optional separate SELECT-only DB user. Falls back to the app's pool.
const readPool = process.env.MCP_DB_USER
  ? mysql.createPool({
      host: process.env.DB_HOST || 'localhost',
      port: parseInt(process.env.DB_PORT || '3306'),
      user: process.env.MCP_DB_USER,
      password: process.env.MCP_DB_PASSWORD || '',
      database: process.env.DB_NAME || 'ditech_fao',
      connectionLimit: 3,
      timezone: '+05:30',
      dateStrings: true,
    })
  : mainPool;

/** Returns an error message if the SQL is not allowed, otherwise null. */
export function checkSql(raw) {
  const sql = String(raw || '').trim().replace(/;\s*$/, '');
  if (!sql) return 'Empty query.';
  if (sql.length > 8000) return 'Query is too long (max 8000 characters).';
  if (!/^(select|with)\b/i.test(sql)) return 'Only SELECT (or WITH … SELECT) queries are allowed.';
  if (sql.includes(';')) return 'Only one statement is allowed (no semicolons).';
  if (/--|#|\/\*/.test(sql)) return 'SQL comments are not allowed.';
  if (/\bfor\s+update\b|\bshare\s+mode\b/i.test(sql)) return 'Locking reads are not allowed.';
  const m = sql.match(BLOCKED_RE);
  if (m) return `"${m[1]}" is not allowed in queries. Readable tables: ${ALLOWED_TABLES.join(', ')} and views ${ALLOWED_VIEWS.join(', ')}.`;
  return null;
}

async function runReadOnly(sql) {
  const conn = await readPool.getConnection();
  let broken = false;
  try {
    await conn.query('START TRANSACTION READ ONLY');
    const [rows] = await conn.query({
      sql: `SELECT * FROM (${sql}) AS q LIMIT ${MAX_ROWS + 1}`,
      timeout: TIMEOUT_MS,
    });
    return rows;
  } catch (e) {
    broken = e.code === 'PROTOCOL_SEQUENCE_TIMEOUT' || e.fatal;
    if (e.code === 'PROTOCOL_SEQUENCE_TIMEOUT') throw new Error(`Query took longer than ${TIMEOUT_MS / 1000}s. Add filters or use aggregates.`);
    if (e.errno === 1060) throw new Error(`${e.message}. Give every selected column a unique alias (e.g. f.id AS firm_id, c.id AS call_id).`);
    throw new Error(e.message);
  } finally {
    if (broken) conn.destroy();
    else {
      try { await conn.query('ROLLBACK'); } catch { /* ignore */ }
      conn.release();
    }
  }
}

async function logQuery(sql, ok, rowCount, error) {
  try {
    await mainPool.query(
      `INSERT INTO audit_log (user_name, user_role, action, table_name, record_name, new_value, created_at)
       VALUES (?,?,?,?,?,?,?)`,
      ['Claude connector', 'mcp', 'mcp.query', null,
       ok ? `${rowCount} rows` : 'rejected/failed',
       JSON.stringify({ sql: String(sql).slice(0, 4000), error: error || undefined }),
       nowIST()]
    );
  } catch { /* logging must never break a query */ }
}

const GUIDE = `DiTech FAO Presales CRM — MySQL database (UK accounting firms prospected by DiTech's presales reps).
All dates/times are stored in India time (IST, +05:30). Money (win_amount, rev_* targets) is in GBP £.
Financial year runs April → March (e.g. "FY 2026-27" = Apr 2026 – Mar 2027).

TABLES
• reps — sales reps (name, initials, status Active/Inactive, daily/monthly targets: calls_per_day, meetings_month, linkedin_per_day, mine_per_day).
• firms — prospect firms. stage: Lead → Suspect → Proposal → Win, or Lost. assigned_rep_id → reps.id.
  last_contact / follow_up are dates; win_amount = deal value £ for won firms; good_lead = 1 means starred as a good lead;
  pricing_model FTE/PAYG/Both; software = accounting software they use; source = lead source; added_at = date added.
• firm_contacts — people at each firm (firm_id → firms.id). is_primary = 1 for the main contact.
• calls — every logged activity. rep_id → reps.id, firm_id → firms.id. rep_name / firm_name / contact_name are copies for convenience.
  type: call, followup, linkedin, email, meeting.
  outcome codes: mtg = Meeting set, cb = Callback, in = Interested, na = No answer, gk = Gatekeeper,
                 ni = Not interested, vm = Voicemail, em = Email, dm = Decision maker reached.
  logged_at = when it was logged; meeting_date = date of the booked meeting; follow_up_date = next follow-up; stage_at_time = firm stage at the time.
  "Meetings booked" = calls with outcome = 'mtg'. "Calls made" usually = type IN ('call','followup').
• reminders — follow-ups/tasks per rep & firm. type: follow-up, meeting, task, linkedin, proposal. due_date, done (0/1), done_at.
  Overdue = done = 0 AND due_date < CURDATE(). history = JSON text log of snoozes/reassignments.
• kpi_targets — targets per rep per financial year (rep_id NULL = default for everyone; fy_id → financial_years.id).
  qual_rate / engage_rate / close_rate = target conversion % (Lead→Suspect, Suspect→Proposal, Proposal→Win). q1..q4_leads = quarterly lead targets.
• financial_years — label, start_year, status (active = current FY).
• work_queue_actions — firms closed from the Work Queue, with reason and who closed them.

VIEWS (ready-made)
• vw_pipeline — open pipeline (not Lost) with assigned rep and primary contact.
• vw_daily_kpis — today's activity per active rep vs targets.
• vw_overdue_reminders — overdue reminders with rep, firm, days overdue.

TIPS
• Use rep names via JOIN reps r ON r.id = c.rep_id (or calls.rep_name).
• Give duplicate column names unique aliases.
• Results are capped at ${MAX_ROWS} rows — aggregate (COUNT/SUM/GROUP BY) for totals instead of listing rows.
• Not readable: user accounts, passwords, audit log, admin settings.`;

async function liveColumns() {
  // Internal lookup of the live schema (columns can differ from the .sql files).
  const names = [...ALLOWED_TABLES, ...ALLOWED_VIEWS];
  const [rows] = await readPool.query(
    `SELECT TABLE_NAME AS t, COLUMN_NAME AS c, COLUMN_TYPE AS ty
       FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN (?)
      ORDER BY TABLE_NAME, ORDINAL_POSITION`,
    [names]
  );
  const byTable = {};
  for (const r of rows) (byTable[r.t] ||= []).push(`${r.c} ${r.ty}`);
  return Object.entries(byTable)
    .map(([t, cols]) => `${t}(${cols.join(', ')})`)
    .join('\n');
}

function buildServer() {
  const server = new McpServer({ name: 'ditech-fao-crm', version: '1.1.0' }, { instructions: SERVER_INSTRUCTIONS });

  server.registerTool('describe_crm', {
    title: 'Describe the CRM database',
    description: 'Explains the DiTech FAO CRM tables, columns, stage and outcome codes. Call this first, before writing any query.',
    inputSchema: {},
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, async () => {
    let cols = '';
    try { cols = await liveColumns(); } catch (e) { cols = `(could not read live columns: ${e.message})`; }
    const editing = EDITS_ON ? EDIT_GUIDE : '\n\nEDITING is switched off on this server (read-only).';
    return { content: [{ type: 'text', text: `${GUIDE}\n${editing}\n\nLIVE COLUMNS\n${cols}` }] };
  });

  server.registerTool('run_query', {
    title: 'Run a read-only SQL query',
    description: `Runs ONE read-only MySQL SELECT query on the DiTech FAO CRM and returns the rows as JSON (max ${MAX_ROWS} rows). ` +
      'Call describe_crm first to learn the tables. No comments or semicolons.',
    inputSchema: { sql: z.string().describe('A single SELECT (or WITH … SELECT) statement') },
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, async ({ sql }) => {
    const problem = checkSql(sql);
    if (problem) {
      await logQuery(sql, false, 0, problem);
      return { isError: true, content: [{ type: 'text', text: problem }] };
    }
    try {
      const rows = await runReadOnly(String(sql).trim().replace(/;\s*$/, ''));
      const truncated = rows.length > MAX_ROWS;
      const out = truncated ? rows.slice(0, MAX_ROWS) : rows;
      await logQuery(sql, true, out.length);
      const note = truncated ? `\n\n(Only the first ${MAX_ROWS} rows are shown — use aggregates or tighter filters for complete numbers.)` : '';
      return { content: [{ type: 'text', text: `${out.length} row(s):\n${JSON.stringify(out)}${note}` }] };
    } catch (e) {
      await logQuery(sql, false, 0, e.message);
      return { isError: true, content: [{ type: 'text', text: `Query failed: ${e.message}` }] };
    }
  });

  registerSheetCheck(server); // read-only, always available
  if (EDITS_ON) registerEditTools(server);
  return server;
}

function secretMatches(given) {
  const secret = process.env.MCP_SECRET || '';
  if (secret.length < 32 || !given) return false;
  const a = crypto.createHash('sha256').update(String(given)).digest();
  const b = crypto.createHash('sha256').update(secret).digest();
  return crypto.timingSafeEqual(a, b);
}

/** Express handler for app.all('/mcp/:key', mcpHandler) */
export async function mcpHandler(req, res) {
  if (!secretMatches(req.params.key)) return res.status(404).json({ error: 'Not found' });

  // Stateless mode: only POST carries MCP messages.
  if (req.method !== 'POST') {
    return res.status(405).set('Allow', 'POST').json({
      jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed.' }, id: null,
    });
  }

  const server = buildServer();
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  res.on('close', () => { transport.close(); server.close(); });
  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (e) {
    console.error('MCP error:', e.message);
    if (!res.headersSent) {
      res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal server error' }, id: null });
    }
  }
}
