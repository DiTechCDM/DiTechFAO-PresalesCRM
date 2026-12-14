// ════════════════════════════════════════════════════════════════
//  check_sheet — READ-ONLY check of uploaded sheet rows against the
//  CRM, before anything is changed (used by the Claude connector).
//
//  For each row it reports: missing / invalid values, duplicates in
//  the sheet, whether the firm already exists (exact or likely match)
//  and which fields differ from what the CRM has. It never writes.
// ════════════════════════════════════════════════════════════════
import { z } from 'zod';
import pool from '../db.js';

const STAGES = ['Lead', 'Suspect', 'Proposal', 'Win', 'Lost'];
const MAX_ROWS = 500;

// Same columns as the CRM's Upload template (Firms DB → Upload).
export const TEMPLATE_COLUMNS = [
  'Firm Name', 'City', 'Region', 'Size', 'Staff Count', 'Companies House', 'Website', 'Switchboard',
  'Software', 'Source', 'Stage', 'Assigned To', 'Firm Notes', 'Win Amount',
  'Contact Name', 'Contact Title', 'Contact Phone', 'Contact Email', 'Contact LinkedIn', 'Contact Notes',
];

const FIELDS = {
  // sheet field  → firms column
  city: 'city', region: 'region', size: 'size', staff_count: 'staff_count', ch_number: 'ch_number',
  website: 'website', main_phone: 'main_phone', software: 'software', source: 'source',
  stage: 'stage', notes: 'notes', win_amount: 'win_amount', follow_up: 'follow_up',
};

const s = z.string().max(5000).optional();
const rowSchema = z.object({
  row: z.number().int().optional().describe('Row number in the sheet'),
  name: z.string().max(300).optional().describe('Firm name'),
  city: s, region: s, size: s, staff_count: z.union([z.number(), z.string().max(20)]).optional(),
  ch_number: s, website: s, main_phone: s, software: s, source: s, stage: s,
  assigned_rep: s, notes: s, win_amount: z.union([z.number(), z.string().max(30)]).optional(),
  follow_up: s,
  contact_name: s, contact_title: s, contact_phone: s, contact_email: s, contact_linkedin: s,
});

const clean = (v) => (v === undefined || v === null ? '' : String(v).trim());
const sameText = (a, b) => clean(a).toLowerCase().replace(/\s+/g, ' ') === clean(b).toLowerCase().replace(/\s+/g, ' ');
const LEGAL = /\b(ltd|limited|llp|plc|lp|inc|co|company|and|the|uk|accountants?|chartered|services|group)\b/g;
const looseName = (n) => clean(n).toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9 ]/g, ' ').replace(LEGAL, ' ').replace(/\s+/g, ' ').trim();
const isDate = (v) => /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(new Date(`${v}T00:00:00Z`).getTime()) && new Date(`${v}T00:00:00Z`).toISOString().slice(0, 10) === v;
const isEmail = (v) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v);

export function registerSheetCheck(server) {
  server.registerTool('check_sheet', {
    title: 'Check sheet rows against the CRM (no changes)',
    description:
      'READ-ONLY. Use this FIRST whenever the user shares a sheet, CSV, list or pasted table of firms/contacts. ' +
      'Map the sheet\'s columns to these fields and send the rows (max 500 per call): name, city, region, size, staff_count, ch_number, ' +
      'website, main_phone, software, source, stage, assigned_rep, notes, win_amount, follow_up, contact_name, contact_title, ' +
      'contact_phone, contact_email, contact_linkedin. It reports per row: problems (missing/invalid values), duplicates in the sheet, ' +
      'whether the firm already exists in the CRM (exact or likely match) and which fields differ. It never changes anything. ' +
      'Show the user the report, explain each problem, and ask them to correct the sheet or confirm what to do. ' +
      'Do not add or update anything until they explicitly confirm which rows and which changes.',
    inputSchema: { rows: z.array(rowSchema).min(1).max(MAX_ROWS) },
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, async ({ rows }) => {
    try {
      const [firms] = await pool.query('SELECT id, name FROM firms');
      const [reps] = await pool.query('SELECT id, name, status FROM reps');
      const exact = new Map(), loose = new Map();
      for (const f of firms) {
        const e = clean(f.name).toLowerCase();
        if (!exact.has(e)) exact.set(e, f);
        const l = looseName(f.name);
        if (l) (loose.get(l) || loose.set(l, []).get(l)).push(f);
      }
      const repByName = new Map(reps.map(r => [r.name.toLowerCase(), r]));

      // Pass 1: classify rows and collect matched firm ids.
      const seen = new Map();
      const out = rows.map((r, i) => {
        const rowNo = r.row ?? i + 2; // row 1 is usually the header
        const name = clean(r.name);
        const problems = [], warnings = [];
        if (!name) problems.push('Firm name is missing');

        if (name) {
          const k = name.toLowerCase();
          if (seen.has(k)) problems.push(`Same firm name as row ${seen.get(k)} in this sheet`);
          else seen.set(k, rowNo);
        }
        const stage = clean(r.stage);
        if (stage && !STAGES.includes(stage)) {
          const fix = STAGES.find(x => x.toLowerCase() === stage.toLowerCase());
          problems.push(fix ? `Stage "${stage}" should be written "${fix}"` : `Stage "${stage}" is not valid (use ${STAGES.join(' / ')})`);
        }
        const rep = clean(r.assigned_rep);
        if (rep && !repByName.has(rep.toLowerCase())) problems.push(`Rep "${rep}" is not in the CRM (reps: ${reps.map(x => x.name).join(', ')})`);
        else if (rep && repByName.get(rep.toLowerCase()).status !== 'Active') warnings.push(`Rep "${rep}" is marked Inactive`);
        const fu = clean(r.follow_up);
        if (fu && !isDate(fu)) problems.push(`Follow-up date "${fu}" must be a real date as YYYY-MM-DD`);
        const wa = clean(r.win_amount).replace(/[£,\s]/g, '');
        if (wa && Number.isNaN(Number(wa))) problems.push(`Win amount "${r.win_amount}" is not a number`);
        const sc = clean(r.staff_count);
        if (sc && !/^\d+$/.test(sc)) warnings.push(`Staff count "${sc}" is not a whole number (the CRM will ignore it)`);
        const em = clean(r.contact_email);
        if (em && !isEmail(em)) problems.push(`Contact email "${em}" does not look valid`);
        if (!clean(r.contact_name) && (em || clean(r.contact_phone) || clean(r.contact_title))) problems.push('Contact details given but no contact name');

        let match = null, likely = [];
        if (name) {
          match = exact.get(name.toLowerCase()) || null;
          if (!match) likely = (loose.get(looseName(name)) || []).slice(0, 3);
        }
        return { rowNo, name, r, problems, warnings, match, likely };
      });

      // Pass 2: compare matched firms field by field.
      const ids = [...new Set(out.filter(o => o.match).map(o => o.match.id))];
      const full = new Map(), contacts = new Map();
      if (ids.length) {
        const [fr] = await pool.query(
          `SELECT f.*, r.name AS rep_name FROM firms f LEFT JOIN reps r ON r.id = f.assigned_rep_id WHERE f.id IN (?)`, [ids]);
        fr.forEach(f => full.set(f.id, f));
        const [cr] = await pool.query('SELECT firm_id, name, email, phone, title FROM firm_contacts WHERE firm_id IN (?)', [ids]);
        cr.forEach(c => (contacts.get(c.firm_id) || contacts.set(c.firm_id, []).get(c.firm_id)).push(c));
      }

      const counts = { new_ok: 0, existing_same: 0, existing_different: 0, likely_match: 0, has_problems: 0 };
      const report = out.map(o => {
        const item = { row: o.rowNo, firm: o.name || '(blank)' };
        if (o.match) {
          const f = full.get(o.match.id) || {};
          const diffs = [];
          for (const [field, col] of Object.entries(FIELDS)) {
            const sheetVal = clean(o.r[field]);
            if (!sheetVal) continue;
            let crmVal = f[col];
            if (col === 'win_amount') { if (Number(sheetVal.replace(/[£,\s]/g, '')) !== Number(crmVal || 0)) diffs.push({ field, sheet: sheetVal, crm: crmVal }); continue; }
            if (col === 'follow_up' && crmVal) crmVal = String(crmVal).slice(0, 10);
            if (!sameText(sheetVal, crmVal)) diffs.push({ field, sheet: sheetVal, crm: crmVal ?? '' });
          }
          const rep = clean(o.r.assigned_rep);
          if (rep && !sameText(rep, f.rep_name)) diffs.push({ field: 'assigned_rep', sheet: rep, crm: f.rep_name ?? '' });
          const cn = clean(o.r.contact_name);
          if (cn) {
            const known = (contacts.get(o.match.id) || []).find(c => sameText(c.name, cn));
            if (!known) diffs.push({ field: 'contact', sheet: `new contact ${cn}`, crm: `contacts: ${(contacts.get(o.match.id) || []).map(c => c.name).join(', ') || 'none'}` });
            else {
              for (const [fld, col] of [['contact_email', 'email'], ['contact_phone', 'phone'], ['contact_title', 'title']]) {
                const v = clean(o.r[fld]);
                if (v && !sameText(v, known[col])) diffs.push({ field: `${cn} ${col}`, sheet: v, crm: known[col] ?? '' });
              }
            }
          }
          item.crm = { status: diffs.length ? 'EXISTS – DIFFERENT' : 'EXISTS – SAME', firm_id: o.match.id, crm_stage: f.stage };
          if (diffs.length) item.differences = diffs;
          diffs.length ? counts.existing_different++ : counts.existing_same++;
        } else if (o.likely.length) {
          item.crm = { status: 'LIKELY MATCH – CHECK', similar_firms: o.likely.map(f => ({ firm_id: f.id, name: f.name })) };
          counts.likely_match++;
        } else {
          item.crm = { status: 'NEW' };
          if (!o.problems.length) counts.new_ok++;
        }
        if (o.problems.length) { item.problems = o.problems; counts.has_problems++; }
        if (o.warnings.length) item.warnings = o.warnings;
        return item;
      });

      const summary =
        `Checked ${rows.length} row(s) — nothing was changed.\n` +
        `• New firms, no problems: ${counts.new_ok}\n` +
        `• Already in CRM, same data: ${counts.existing_same}\n` +
        `• Already in CRM, different data: ${counts.existing_different}\n` +
        `• Likely the same as an existing firm (name spelled differently): ${counts.likely_match}\n` +
        `• Rows with problems to fix: ${counts.has_problems}\n\n` +
        'NEXT: show the user this report in plain words. For problem rows, say what to fix and ask for a corrected sheet ' +
        `(CRM template columns: ${TEMPLATE_COLUMNS.join(', ')}; dates as YYYY-MM-DD; stage one of ${STAGES.join('/')}; ` +
        `Assigned To must be an existing rep). For "different data" rows, list the differences and ask which ones to apply. ` +
        'For likely matches, ask whether it is the same firm. Change nothing until the user confirms exactly what to do. ' +
        'Large confirmed imports (more than ~25 new firms) are better done with Firms DB → Upload in the CRM, ' +
        'but warn that Upload OVERWRITES existing firms that have the same name.';
      return { content: [{ type: 'text', text: `${summary}\n\nROWS:\n${JSON.stringify(report)}` }] };
    } catch (e) {
      return { isError: true, content: [{ type: 'text', text: `Could not check the sheet: ${e.message}. Nothing was changed.` }] };
    }
  });
}
