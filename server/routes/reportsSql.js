/* ════════════════════════════════════════════════════════════════
   Reports tab (/reports) — the report queries. Read-only.

   Ported from the "CRM Reports tab: prototype and developer handoff"
   (PHP + vw_rpt_calls). The handoff's view is built inline here as a
   derived table instead of being installed in the database, so this
   feature needs NO schema change: the indexes it relies on
   (calls.logged_at, calls.rep_id+logged_at, calls.firm_id) already exist.

   If the optional Call Tracker fields (calls.spoke_to and
   calls.response_code, handoff file 02_call_tracker_fields.sql) are
   added later, they are picked up automatically and used before the
   note-based estimate.
   ════════════════════════════════════════════════════════════════ */
import pool from '../db.js';

/* ── :name placeholders → ? (only letters/underscores after the colon,
      so '06:30:00' and '%H:%i' inside SQL strings are left alone) ── */
export function bind(sql, params = {}) {
  const values = [];
  const text = sql.replace(/:([a-z][a-z_]*)\b/g, (_m, k) => {
    if (!(k in params)) throw new Error(`Missing SQL parameter :${k}`);
    values.push(params[k]);
    return '?';
  });
  return [text, values];
}

export async function q(sql, params = {}, conn = pool) {
  const [text, values] = bind(sql, params);
  const [rows] = await conn.query(text, values);
  return rows;
}

/** MySQL returns SUM()/DECIMAL as strings: turn numeric strings into numbers,
 *  except ids and dates (keys ending in id / date / on). */
export function numify(rows) {
  return rows.map(r => {
    const o = { ...r };
    for (const [k, v] of Object.entries(o)) {
      if (typeof v === 'string' && /^-?\d+(\.\d+)?$/.test(v) && !/(^|_)(id|date|on)$/.test(k)) o[k] = Number(v);
    }
    return o;
  });
}

/* ── Column check, cached for 5 minutes ── */
const colCache = new Map();
export async function hasColumn(table, col) {
  const k = `${table}.${col}`;
  const hit = colCache.get(k);
  if (hit && Date.now() - hit.at < 300000) return hit.v;
  const [rows] = await pool.query(`SHOW COLUMNS FROM \`${table}\` LIKE ?`, [col]);
  const v = rows.length > 0;
  colCache.set(k, { v, at: Date.now() });
  return v;
}

/* ── The view (handoff file 01 / 02) as a derived table ── */

const N = "LOWER(COALESCE(c.notes,''))";
const RESPONSE_CASE = `CASE
      WHEN TRIM(COALESCE(c.notes,'')) = '' THEN 'No note'
      WHEN ${N} REGEXP 'not in use|cannot be connected|not getting connected|no official|wrong number|number not' THEN 'Bad or no number'
      WHEN c.outcome IN ('mtg','in')
        OR (${N} REGEXP 'teams meeting|zoom|google meet|meeting link|for meeting|book(ed)? a meeting'
            AND ${N} NOT REGEXP 'no time for|dont have time|don.t have time') THEN 'Meeting or interest'
      WHEN ${N} REGEXP 'already|in-house|inhouse|internal|india|sri ?lanka|outsourcing company|have team|have a team' THEN 'Already has team or provider'
      WHEN ${N} REGEXP 'not looking|dont outsource|don.t outsource|not interested|no requirement|tried it|enough clients|dont need|don.t need' THEN 'Not looking'
      WHEN ${N} REGEXP '\\\\b(jan|january|feb|february)\\\\b|new year|christmas|deadline' THEN 'Busy season - call Jan or Feb'
      WHEN ${N} REGEXP 'mail|message|massage' THEN 'Asked for email'
      WHEN ${N} REGEXP 'leave|avail|avalaible|not in|not on desk|from home|meeting|busy|with client|out for|closed|dont work|don.t work' THEN 'DM unavailable or busy'
      WHEN ${N} REGEXP 'call back|call you back|callback|call me|\\\\bring\\\\b|try calling|try again|tomorrow|next week|later|[0-9] ?pm|[0-9] ?am|monday|tuesday|wednesday|thursday|friday|minutes' THEN 'Call back at a time'
      WHEN ${N} REGEXP 'discuss|colleague|boss|find out|let you know' THEN 'Discussing internally'
      ELSE 'Other'
    END`;
const REAL_DM_CASE = `CASE
      WHEN c.outcome IN ('mtg','in') THEN 1
      WHEN c.outcome = 'dm' AND ${N} REGEXP 'transferred the call and (s?he|they) said' THEN 1
      WHEN c.outcome = 'dm' AND ${N} NOT REGEXP 'avail|avalaible|not in\\\\b|leave|from home|in meeting|is meeting|in a meeting|in client meeting|other call|not on desk|\\\\bpa\\\\b|accountant|partner said|other partner|business support|admin|\\\\bgk\\\\b|gatekeeper|reception|not in use|cannot be connected|dropped|out for|is busy with|spoke with|spoke to|colleague|callegue' THEN 1
      ELSE 0
    END`;
// logged_at is IST. BST runs from 01:00 UTC (06:30 IST) on the last Sunday of March
// to 01:00 UTC on the last Sunday of October: UK = IST - 4h30 in BST, IST - 5h30 otherwise.
const UK_TIME = `c.logged_at - INTERVAL (CASE WHEN c.logged_at >= TIMESTAMP(DATE(CONCAT(YEAR(c.logged_at),'-03-31')) - INTERVAL (DAYOFWEEK(CONCAT(YEAR(c.logged_at),'-03-31'))-1) DAY, '06:30:00') AND c.logged_at < TIMESTAMP(DATE(CONCAT(YEAR(c.logged_at),'-10-31')) - INTERVAL (DAYOFWEEK(CONCAT(YEAR(c.logged_at),'-10-31'))-1) DAY, '06:30:00') THEN 270 ELSE 330 END) MINUTE`;

/** Returns "(SELECT … FROM calls c)" — use as `${view} v`. */
export function rptView({ callFields = false } = {}) {
  const response = callFields ? `COALESCE(NULLIF(c.response_code,''), ${RESPONSE_CASE})` : RESPONSE_CASE;
  const realDm = callFields ? `CASE WHEN c.spoke_to IS NOT NULL THEN (c.spoke_to = 'dm') ELSE ${REAL_DM_CASE} END` : REAL_DM_CASE;
  return `(SELECT
  c.id AS call_id, c.rep_id, c.rep_name, c.firm_id, c.firm_name, c.contact_name, c.type, c.outcome, c.notes,
  c.stage_at_time, c.follow_up_date, c.meeting_date,
  c.logged_at AS logged_ist,
  DATE(c.logged_at) AS call_date,
  ${UK_TIME} AS logged_uk,
  ${response} AS response_type,
  ${realDm} AS real_dm
FROM calls c)`;
}

/* ── Date helpers (YYYY-MM-DD strings, no time zone involved) ── */
export function addDays(date, days) {
  const [y, m, d] = date.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d + days));
  return t.toISOString().slice(0, 10);
}
export function weekdaysBetween(from, to) {
  let n = 0;
  for (let d = from; d <= to; d = addDays(d, 1)) {
    const [y, m, dd] = d.split('-').map(Number);
    const wd = new Date(Date.UTC(y, m - 1, dd)).getUTCDay();
    if (wd !== 0 && wd !== 6) n++;
  }
  return n;
}

export const HOW_TO_HANDLE = {
  'Meeting or interest': 'Book it on the call: offer two slots and send the invite while they are on the line.',
  'Asked for email': 'Ask one question first (year-end, bookkeeping, tax or payroll?). Send within the hour, log it, book the follow-up call before hanging up.',
  'Call back at a time': 'Put the reminder at that exact UK time and call on the minute.',
  'DM unavailable or busy': 'Get the decision maker direct email and best time from whoever answers. Send a LinkedIn request the same day.',
  'Busy season - call Jan or Feb': 'Agree, and book an exact February slot with a calendar invite.',
  'Not looking': 'Ask: is capacity fine, or did outsourcing go badly before? Then the MTD angle or a 5-job trial.',
  'Already has team or provider': 'Offer to be their second team for peak season. Ask how they track jobs today.',
  'Bad or no number': 'Research the number. Use LinkedIn and email meanwhile.',
  'Discussing internally': 'Call in 2 working days to ask what they decided.',
  'No note': 'Every call needs a note.',
  'Other': '',
};

/* ════════════════════════ the reports ════════════════════════
   ctx = { V (view sql), P (params), REP_V (rep filter on v), rep, from, to, today, days } */

export async function rReps() {
  return numify(await q(`SELECT id, name, status, calls_per_day, linkedin_per_day, meetings_month FROM reps ORDER BY status, name`));
}

async function totals(ctx, fromKey, toKey) {
  const { V, P, REP_V } = ctx;
  const row = numify(await q(`
SELECT COUNT(*) AS activities,
       COALESCE(SUM(v.type IN ('call','followup')),0) AS calls,
       COUNT(DISTINCT v.firm_id) AS firms_touched,
       COALESCE(SUM(v.outcome = 'dm' AND v.type IN ('call','followup')),0) AS logged_as_dm,
       COALESCE(SUM(v.real_dm),0) AS real_dm_talks,
       COALESCE(SUM(v.outcome = 'gk' AND v.type IN ('call','followup')),0) AS gatekeeper,
       COALESCE(SUM(v.outcome IN ('vm','na') AND v.type IN ('call','followup')),0) AS voicemail_no_answer,
       COALESCE(SUM(v.outcome = 'mtg'),0) AS meetings_booked,
       COALESCE(SUM(v.type = 'email'),0) AS emails_logged,
       COALESCE(SUM(v.type = 'linkedin'),0) AS linkedin_logged,
       COUNT(DISTINCT v.call_date) AS days_worked
FROM ${V} v
WHERE v.logged_ist >= :${fromKey} AND v.logged_ist < :${toKey} ${REP_V}`, P))[0];

  const repFirst = P.rep !== '' ? ' AND z.rep_id = :rep' : '';
  const n = await q(`
SELECT COUNT(*) AS n FROM (
  SELECT firm_id, rep_id, logged_at, ROW_NUMBER() OVER (PARTITION BY firm_id ORDER BY logged_at) AS rn
  FROM calls WHERE firm_id IS NOT NULL
) z
WHERE z.rn = 1 AND z.logged_at >= :${fromKey} AND z.logged_at < :${toKey} ${repFirst}`, P);
  row.new_firms_tried = Number(n[0].n);
  return row;
}

export async function rSummary(ctx) {
  const { V, P, REP_V, from, to, today } = ctx;
  const current = await totals(ctx, 'from', 'to');
  const previous = await totals(ctx, 'prev_from', 'prev_to');

  // Targets from the reps table: one rep, or all active reps together.
  const t = (P.rep !== ''
    ? await q(`SELECT calls_per_day, linkedin_per_day, meetings_month FROM reps WHERE id = :rep`, P)
    : await q(`SELECT SUM(calls_per_day) AS calls_per_day, SUM(linkedin_per_day) AS linkedin_per_day, SUM(meetings_month) AS meetings_month FROM reps WHERE status = 'Active'`)
  )[0] || { calls_per_day: 0, linkedin_per_day: 0, meetings_month: 0 };
  const wd = weekdaysBetween(from, to < today ? to : today);
  const targets = {
    working_days: wd,
    calls: Number(t.calls_per_day || 0) * wd,
    linkedin: Number(t.linkedin_per_day || 0) * wd,
    meetings: Math.round(Number(t.meetings_month || 0) * wd / 21.7 * 10) / 10,
    meetings_month: Number(t.meetings_month || 0),
  };

  const mtd = await q(`SELECT COALESCE(SUM(v.outcome = 'mtg'),0) AS n FROM ${V} v WHERE v.logged_ist >= :m_from AND v.logged_ist < :to ${REP_V}`,
    { ...P, m_from: to.slice(0, 8) + '01 00:00:00' });

  let notOwned = null;
  if (P.rep !== '') {
    notOwned = Number((await q(`
SELECT COUNT(DISTINCT v.firm_id) AS n
FROM ${V} v JOIN firms f ON f.id = v.firm_id
WHERE v.logged_ist >= :from AND v.logged_ist < :to AND v.rep_id = :rep
  AND (f.assigned_rep_id IS NULL OR f.assigned_rep_id <> v.rep_id)`, P))[0].n);
  }

  return {
    current, previous, targets,
    meetings_month_to_date: Number(mtd[0].n),
    firms_called_not_owned: notOwned,
  };
}

export async function rDaily({ V, P, REP_V }) {
  return numify(await q(`
WITH fc AS (SELECT firm_id, MIN(logged_at) AS first_at FROM calls WHERE firm_id IS NOT NULL GROUP BY firm_id)
SELECT v.call_date,
       MAX(v.rep_name) AS rep,
       COUNT(*) AS activities,
       SUM(v.type IN ('call','followup')) AS calls,
       COUNT(DISTINCT v.firm_id) AS firms,
       COUNT(DISTINCT CASE WHEN DATE(fc.first_at) = v.call_date THEN v.firm_id END) AS new_firms,
       SUM(v.outcome = 'dm' AND v.type IN ('call','followup')) AS logged_as_dm,
       SUM(v.real_dm) AS real_dm_talks,
       SUM(v.outcome = 'gk' AND v.type IN ('call','followup')) AS gatekeeper,
       SUM(v.outcome IN ('vm','na') AND v.type IN ('call','followup')) AS voicemail_no_answer,
       SUM(v.outcome = 'mtg') AS meetings,
       SUM(v.type = 'email') AS emails,
       SUM(v.type = 'linkedin') AS linkedin,
       TIME_FORMAT(MIN(v.logged_uk), '%H:%i') AS first_call_uk,
       TIME_FORMAT(MAX(v.logged_uk), '%H:%i') AS last_call_uk
FROM ${V} v
LEFT JOIN fc ON fc.firm_id = v.firm_id
WHERE v.logged_ist >= :from AND v.logged_ist < :to ${REP_V}
GROUP BY v.call_date, v.rep_id
ORDER BY v.call_date, rep`, P));
}

export async function rActions({ V, P, rep }) {
  const REP_K = rep !== '' ? ' AND rep_id = :rep' : '';
  return numify(await q(`
WITH k AS (
  SELECT * FROM ${V} kv WHERE logged_ist >= :sig_from AND logged_ist < :to ${REP_K}
),
sig AS (
  SELECT firm_id, MAX(logged_ist) AS last_signal FROM k WHERE response_type = 'Meeting or interest' GROUP BY firm_id
),
fd AS (
  SELECT rep_id, MAX(rep_name) AS rep_name, MAX(firm_id) AS firm_id, call_date,
         MAX(firm_name) AS firm_name_logged, MAX(contact_name) AS contact_logged,
         COUNT(*) AS calls_today, MAX(real_dm) AS real_dm,
         GROUP_CONCAT(CONCAT(DATE_FORMAT(logged_uk, '%H:%i'), ' ', COALESCE(NULLIF(TRIM(notes), ''), '(no note)'))
                      ORDER BY logged_ist SEPARATOR ' | ') AS notes_today,
         SUBSTRING_INDEX(GROUP_CONCAT(response_type ORDER BY logged_ist DESC SEPARATOR '~'), '~', 1) AS last_response,
         SUBSTRING_INDEX(GROUP_CONCAT(outcome ORDER BY logged_ist DESC SEPARATOR '~'), '~', 1) AS last_outcome,
         MAX(logged_ist) AS last_call_ist
  FROM k
  WHERE logged_ist >= :from
  GROUP BY rep_id, COALESCE(firm_id, CONCAT('name|', firm_name)), call_date
),
x AS (
  SELECT fd.*,
         COALESCE(f.name, fd.firm_name_logged) AS firm,
         COALESCE(pc.name, fd.contact_logged) AS contact,
         f.stage, f.city, COALESCE(f.good_lead, 0) AS good_lead,
         (SELECT COUNT(*) FROM calls y WHERE y.firm_id = fd.firm_id AND y.logged_at <= fd.last_call_ist) AS attempts_to_date,
         (SELECT COUNT(*) FROM calls y WHERE y.firm_id = fd.firm_id
             AND y.logged_at > fd.last_call_ist - INTERVAL 7 DAY AND y.logged_at <= fd.last_call_ist) AS calls_last_7d,
         CASE WHEN sig.last_signal BETWEEN fd.last_call_ist - INTERVAL 14 DAY AND fd.last_call_ist THEN 1 ELSE 0 END AS meeting_signal
  FROM fd
  LEFT JOIN firms f ON f.id = fd.firm_id
  LEFT JOIN firm_contacts pc ON pc.firm_id = fd.firm_id AND pc.is_primary = 1
  LEFT JOIN sig ON sig.firm_id = fd.firm_id
),
p AS (
  SELECT x.*,
    CASE
      WHEN stage = 'Win' THEN 'P2 Warm'
      WHEN stage = 'Lost' THEN 'P4 Nurture'
      WHEN meeting_signal = 1 THEN 'P1 Hot'
      WHEN last_response IN ('Busy season - call Jan or Feb','Not looking','Already has team or provider','Bad or no number')
           AND COALESCE(stage, '') NOT IN ('Suspect','Proposal') THEN 'P4 Nurture'
      WHEN stage IN ('Suspect','Proposal') OR good_lead = 1
           OR (real_dm = 1 AND last_response IN ('Asked for email','Call back at a time','Discussing internally')) THEN 'P2 Warm'
      ELSE 'P3 Follow up'
    END AS priority,
    LEAST(5, GREATEST(1, 1 + 2 * meeting_signal + (stage = 'Suspect') + 2 * (stage = 'Proposal') + real_dm + good_lead
                         - (last_response IN ('Not looking','Already has team or provider')))) AS warmth,
    (calls_last_7d >= 5 AND meeting_signal = 0 AND NOT (real_dm = 1 AND last_response = 'Call back at a time')) AS over_called
  FROM x
)
SELECT call_date, priority, warmth, firm, contact, city, COALESCE(stage, '') AS stage, rep_name AS rep, rep_id,
       calls_today, last_outcome, IF(real_dm = 1, 'Yes', 'No') AS spoke_to_dm, last_response,
       notes_today,
       CASE
         WHEN stage = 'Win' THEN 'Existing client: check in on the work and ask for a referral.'
         WHEN stage = 'Lost' THEN 'Marked Lost: only call again if something has changed.'
         WHEN meeting_signal = 1 THEN 'Book the meeting now: offer two slots and send the invite during the call. Log the outcome as Meeting.'
         WHEN over_called = 1 THEN 'Called too often: pause calls, switch to email or LinkedIn, one call next week.'
         WHEN last_response = 'Asked for email' THEN 'Send a short tailored email within the hour and log it, then call in 2 working days and refer to it.'
         WHEN last_response = 'Call back at a time' THEN 'Call back at the exact time they gave (see notes), with the reminder in UK time.'
         WHEN last_response = 'DM unavailable or busy' THEN 'Ask whoever answers for the decision maker direct email and best time, and send a LinkedIn request.'
         WHEN last_response = 'Busy season - call Jan or Feb' THEN 'Agree, and book a February slot with a calendar invite. Add to the Jan-Feb list.'
         WHEN last_response = 'Not looking' THEN 'Ask why (capacity fine, or a bad experience?). Try the MTD angle or a 5-job trial, otherwise park for 90 days.'
         WHEN last_response = 'Already has team or provider' THEN 'Offer to be their second team for peak season, and ask how they track jobs today.'
         WHEN last_response = 'Bad or no number' THEN 'Find the right number (website, Companies House), and use LinkedIn and email meanwhile.'
         WHEN last_response = 'Discussing internally' THEN 'Call in 2 working days to ask what they decided, and offer 15 minutes with the decision maker.'
         WHEN last_response = 'No note' THEN 'Add a note: every call needs one.'
         ELSE 'Read the note and choose the next step.'
       END AS next_action,
       CASE
         WHEN over_called = 1 THEN call_date + INTERVAL 7 DAY
         WHEN meeting_signal = 0 AND last_response IN ('Asked for email','Discussing internally')
              THEN call_date + INTERVAL (CASE DAYOFWEEK(call_date) WHEN 5 THEN 4 WHEN 6 THEN 4 WHEN 7 THEN 3 ELSE 2 END) DAY
         WHEN meeting_signal = 0 AND last_response = 'Busy season - call Jan or Feb'
              THEN CASE WHEN MONTH(call_date) = 1 THEN DATE(CONCAT(YEAR(call_date), '-02-02'))
                        WHEN MONTH(call_date) >= 11 THEN DATE(CONCAT(YEAR(call_date) + 1, '-02-02'))
                        ELSE call_date + INTERVAL 30 DAY END
         WHEN meeting_signal = 0 AND last_response = 'Not looking' THEN call_date + INTERVAL 90 DAY
         WHEN meeting_signal = 0 AND last_response = 'Already has team or provider' THEN call_date + INTERVAL 30 DAY
         ELSE call_date + INTERVAL (CASE DAYOFWEEK(call_date) WHEN 6 THEN 3 WHEN 7 THEN 2 ELSE 1 END) DAY
       END AS next_step_on,
       attempts_to_date, calls_last_7d, firm_id
FROM p
ORDER BY call_date DESC, priority, warmth DESC, firm`, P));
}

export async function rResponses({ V, P, REP_V }) {
  const sql = (a, b) => `
SELECT v.response_type, COUNT(*) AS calls, SUM(v.real_dm) AS real_dm_talks
FROM ${V} v
WHERE v.logged_ist >= :${a} AND v.logged_ist < :${b} ${REP_V}
GROUP BY v.response_type`;
  const cur = numify(await q(sql('from', 'to'), P));
  const prev = numify(await q(sql('prev_from', 'prev_to'), P));
  const prevBy = Object.fromEntries(prev.map(r => [r.response_type, r.calls]));
  const total = cur.reduce((s, r) => s + r.calls, 0) || 1;
  const prevTotal = prev.reduce((s, r) => s + r.calls, 0) || 1;
  const round3 = x => Math.round(x * 1000) / 1000;
  return cur.map(r => ({
    response_type: r.response_type,
    calls: r.calls,
    share: round3(r.calls / total),
    previous_calls: prevBy[r.response_type] || 0,
    previous_share: round3((prevBy[r.response_type] || 0) / prevTotal),
    real_dm_talks: r.real_dm_talks,
    how_to_handle: HOW_TO_HANDLE[r.response_type] ?? '',
  })).sort((a, b) => b.calls - a.calls);
}

export async function rHours({ V, P, REP_V }) {
  const rows = numify(await q(`
SELECT HOUR(v.logged_uk) AS uk_hour, COUNT(*) AS calls,
       SUM(v.outcome = 'dm') AS logged_as_dm, SUM(v.real_dm) AS real_dm_talks, SUM(v.outcome = 'gk') AS gatekeeper
FROM ${V} v
WHERE v.logged_ist >= :from AND v.logged_ist < :to AND v.type IN ('call','followup') ${REP_V}
GROUP BY HOUR(v.logged_uk)
ORDER BY uk_hour`, P));
  const pad = n => String(n).padStart(2, '0');
  const round3 = x => Math.round(x * 1000) / 1000;
  return rows.map(r => ({
    ...r,
    uk_hour: `${pad(r.uk_hour)}:00-${pad(r.uk_hour + 1)}:00`,
    dm_rate: r.calls ? round3(r.logged_as_dm / r.calls) : 0,
    real_dm_rate: r.calls ? round3(r.real_dm_talks / r.calls) : 0,
  }));
}

export async function rOvercalled({ V, P, REP_V, days }) {
  const min = days <= 1 ? 3 : (days <= 7 ? 4 : 8);
  const rows = numify(await q(`
SELECT MAX(v.firm_id) AS firm_id,
       COALESCE(MAX(f.name), MAX(v.firm_name)) AS firm,
       COALESCE(MAX(f.stage), '') AS stage,
       COUNT(*) AS calls_in_period,
       SUM(v.real_dm) AS real_dm_talks,
       MAX(t.total) AS attempts_ever,
       DATE(MAX(v.logged_ist)) AS last_call_on
FROM ${V} v
LEFT JOIN firms f ON f.id = v.firm_id
LEFT JOIN (SELECT firm_id, COUNT(*) AS total FROM calls GROUP BY firm_id) t ON t.firm_id = v.firm_id
WHERE v.logged_ist >= :from AND v.logged_ist < :to ${REP_V}
GROUP BY COALESCE(v.firm_id, v.firm_name)
HAVING COUNT(*) >= :min_calls
ORDER BY calls_in_period DESC, firm`, { ...P, min_calls: min }));
  return rows.map(r => ({
    ...r,
    advice: Number(r.real_dm_talks) === 0
      ? 'No real conversation yet: switch to email or LinkedIn, one call next week.'
      : 'Pause calls and agree one fixed time with the contact.',
  }));
}

export async function rMeetings({ P, rep, to }) {
  // From the start of the financial year (April) that contains the end date.
  const y = Number(to.slice(0, 4));
  const fyStart = `${Number(to.slice(5, 7)) >= 4 ? y : y - 1}-04-01 00:00:00`;
  const REP_C = rep !== '' ? ' AND c.rep_id = :rep' : '';
  return numify(await q(`
SELECT COALESCE(f.name, c.firm_name) AS firm, c.contact_name AS contact, c.rep_name AS rep,
       DATE(c.logged_at) AS booked_on, c.meeting_date AS meeting_on, c.notes,
       COALESCE(f.stage, '') AS stage_now, f.last_contact AS last_contact_on,
       DATEDIFF(DATE(:asof), f.last_contact) AS days_since_contact,
       CASE
         WHEN f.stage = 'Win' THEN 'Won'
         WHEN f.stage = 'Lost' THEN 'Lost'
         WHEN f.stage IS NULL OR f.stage IN ('', 'Lead') THEN 'Stalled: stage never moved'
         WHEN f.last_contact IS NULL OR DATEDIFF(DATE(:asof), f.last_contact) > 14 THEN 'Stalled: no contact for 14+ days'
         ELSE 'In progress'
       END AS status,
       c.firm_id
FROM calls c
LEFT JOIN firms f ON f.id = c.firm_id
WHERE c.outcome = 'mtg' AND c.logged_at >= :fy_from AND c.logged_at < :to ${REP_C}
ORDER BY c.logged_at DESC`, { ...P, fy_from: fyStart }));
}

// Firms whose latest call (last 120 days) said "call after the deadline / in the new year".
export async function rNurture({ V, P, rep }) {
  const REP_K = rep !== '' ? ' AND rep_id = :rep' : '';
  return numify(await q(`
WITH k AS (
  SELECT * FROM ${V} kv WHERE logged_ist >= :n_from AND logged_ist < :to ${REP_K}
),
latest AS (
  SELECT k.*, ROW_NUMBER() OVER (PARTITION BY firm_id ORDER BY logged_ist DESC) AS rn
  FROM k WHERE firm_id IS NOT NULL
)
SELECT COALESCE(f.name, l.firm_name) AS firm, l.contact_name AS contact, l.rep_name AS rep,
       l.call_date AS said_on, l.notes AS what_they_said, COALESCE(f.stage, '') AS stage,
       GREATEST(l.call_date + INTERVAL 7 DAY,
         CASE
           WHEN LOWER(l.notes) REGEXP 'first week|1st week|early jan' THEN DATE(CONCAT(YEAR(l.call_date) + (MONTH(l.call_date) >= 11), '-01-05'))
           WHEN LOWER(l.notes) REGEXP 'end of jan|jan end|end jan|january end|end of january' THEN DATE(CONCAT(YEAR(l.call_date) + (MONTH(l.call_date) >= 11), '-01-26'))
           WHEN LOWER(l.notes) REGEXP '\\\\bfeb' THEN DATE(CONCAT(YEAR(l.call_date) + (MONTH(l.call_date) >= 11), '-02-09'))
           WHEN LOWER(l.notes) REGEXP 'deadline' THEN DATE(CONCAT(YEAR(l.call_date) + (MONTH(l.call_date) >= 11), '-02-02'))
           WHEN LOWER(l.notes) REGEXP '\\\\bjan|new year|christmas' THEN DATE(CONCAT(YEAR(l.call_date) + (MONTH(l.call_date) >= 11), '-01-12'))
           ELSE l.call_date + INTERVAL 30 DAY
         END) AS call_again_on,
       l.firm_id
FROM latest l
LEFT JOIN firms f ON f.id = l.firm_id
WHERE l.rn = 1
  AND l.response_type = 'Busy season - call Jan or Feb'
  AND COALESCE(f.stage, '') NOT IN ('Win', 'Lost')
ORDER BY call_again_on, said_on DESC`, P));
}

export async function rPipeline({ P, rep }) {
  const REP_F = rep !== '' ? ' WHERE f.assigned_rep_id = :rep' : '';
  return numify(await q(`
SELECT COALESCE(r.name, 'Unassigned') AS owner, COALESCE(r.status, '') AS owner_status,
       COUNT(*) AS firms,
       SUM(f.stage = 'Lead') AS lead_firms,
       SUM(f.stage = 'Suspect') AS suspect,
       SUM(f.stage = 'Proposal') AS proposal,
       SUM(f.stage = 'Win') AS won,
       SUM(f.stage = 'Lost') AS lost,
       SUM(f.stage IS NULL OR f.stage = '') AS no_stage,
       SUM(f.stage IN ('Suspect','Proposal') AND f.follow_up >= DATE(:asof)) AS open_with_next_step,
       SUM(f.stage IN ('Suspect','Proposal') AND (f.last_contact IS NULL OR f.last_contact < DATE(:asof) - INTERVAL 60 DAY)) AS open_cold_60_days,
       SUM(f.good_lead = 1) AS starred,
       COALESCE(SUM(f.win_amount), 0) AS won_value_gbp
FROM firms f
LEFT JOIN reps r ON r.id = f.assigned_rep_id
${REP_F}
GROUP BY COALESCE(r.name, 'Unassigned'), r.status
ORDER BY firms DESC`, P));
}
