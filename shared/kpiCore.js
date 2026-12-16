/* DiTech daily KPI report (/daily-report): shared logic for the page (src/panels/DailyReport.tsx) and the server (server/routes/dailyReport.js).
   Pure functions only (no DOM, no network). Exposes globalThis.KPI. */
(function (G) {
'use strict';
const DAY = 864e5;
const MN = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
const MONTHS_LONG = ['January','February','March','April','May','June','July','August','September','October','November','December'];
const BANK = ['2026-01-01','2026-04-03','2026-04-06','2026-05-04','2026-05-25','2026-08-31','2026-12-25','2026-12-28',
  '2027-01-01','2027-03-26','2027-03-29','2027-05-03','2027-05-31','2027-08-30','2027-12-27','2027-12-28',
  '2028-01-03','2028-04-14','2028-04-17','2028-05-01','2028-05-29','2028-08-28','2028-12-25','2028-12-26'];
// Link to the live page in the CRM, for emails. Worked out when an email is built:
// CRM_URL on the server (e.g. https://crm.example.com), else the base set with setPageBase, else the browser's origin.
let pageBase = '';
const setPageBase = b => { pageBase = String(b || '').replace(/\/+$/, ''); };
const pageUrl = () => ((typeof process !== 'undefined' && process.env && process.env.CRM_URL) || pageBase || (G.location ? G.location.origin : '')).replace(/\/+$/, '') + '/daily-report';

// ---------------------------------------------------------------- dates (all UTC-midnight Date objects)
const ymd = d => d.toISOString().slice(0, 10);
const ymOf = d => d.toISOString().slice(0, 7);
const pd = s => new Date(String(s).slice(0, 10) + 'T00:00:00Z');
const add = (d, n) => new Date(+d + n * DAY);
const isWork = d => d.getUTCDay() % 6 !== 0 && !BANK.includes(ymd(d));
const addWork = (d, n) => { let x = new Date(d); while (n > 0) { x = add(x, 1); if (isWork(x)) n--; } return x; };
const nextWork = d => addWork(d, 1);
const prevWork = d => { let x = add(d, -1); while (!isWork(x)) x = add(x, -1); return x; };
const wdBetween = (a, b) => { let n = 0; for (let x = new Date(a); x <= b; x = add(x, 1)) if (isWork(x)) n++; return n; };
const monthBounds = d => [new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1)), new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0))];
const fyStart = d => new Date(Date.UTC(d.getUTCMonth() >= 3 ? d.getUTCFullYear() : d.getUTCFullYear() - 1, 3, 1));
const fyMonths = d => { const s = fyStart(d); return [...Array(12)].map((_, i) => new Date(Date.UTC(s.getUTCFullYear(), s.getUTCMonth() + i, 1))); };
const fyLabel = d => { const y = fyStart(d).getUTCFullYear(); return `FY ${y}-${String(y + 1).slice(2)}`; };
const fmtD = d => d.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });
const fmtShort = d => d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });
const fmtLong = d => d.toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
function fmtRange(a, b) {
  if (+a === +b) return fmtLong(a);
  const [ms, me] = monthBounds(a);
  if (+a === +ms && +b === +me) return `${MONTHS_LONG[a.getUTCMonth()]} ${a.getUTCFullYear()}`;
  if (a.getUTCMonth() === b.getUTCMonth() && a.getUTCFullYear() === b.getUTCFullYear()) return `${a.getUTCDate()}–${b.getUTCDate()} ${MONTHS_LONG[a.getUTCMonth()]} ${a.getUTCFullYear()}`;
  return `${fmtShort(a)} – ${fmtShort(b)} ${b.getUTCFullYear()}`;
}
function ukTime(s) {
  if (!s) return '';
  const t = new Date(String(s).replace(' ', 'T') + 'Z');
  const y = t.getUTCFullYear();
  const lastSun = m => { let d = new Date(Date.UTC(y, m + 1, 0)); while (d.getUTCDay()) d = add(d, -1); return d; };
  const bst = t >= new Date(+lastSun(2) + 6.5 * 36e5) && t < new Date(+lastSun(9) + 6.5 * 36e5);
  const u = new Date(+t - (bst ? 270 : 330) * 6e4);
  return `${u.getUTCDate()} ${MN[u.getUTCMonth()]}, ${String(u.getUTCHours()).padStart(2, '0')}:${String(u.getUTCMinutes()).padStart(2, '0')} UK`;
}
// Report periods. today = the day the report is read (Date).
function periodFor(kind, today) {
  if (kind === 'daily' || kind === 'yesterday') { const t = prevWork(today); return [t, t]; }
  if (kind === 'weekly' || kind === 'lastweek') { let mon = add(today, -((today.getUTCDay() + 6) % 7) - 7); return [mon, add(mon, 6)]; }
  if (kind === 'thisweek') { const mon = add(today, -((today.getUTCDay() + 6) % 7)); const t = add(today, -1); return t < mon ? periodFor('lastweek', today) : [mon, t]; }
  if (kind === 'monthly' || kind === 'lastmonth') { const [s] = monthBounds(today); const e = add(s, -1); return [monthBounds(e)[0], e]; }
  if (kind === 'thismonth') { const [s] = monthBounds(today); const t = add(today, -1); return t < s ? periodFor('lastmonth', today) : [s, t]; }
  if (kind === 'fytd') { const t = add(today, -1); return [fyStart(t), t]; }
  return periodFor('daily', today);
}

// ---------------------------------------------------------------- targets
// doc = { base: {mtg, nw, calls, li}, months: {'2026-12': {...}} }; repRow from the CRM reps query.
function targetResolver(doc, repRow) {
  doc = doc || {}; repRow = repRow || {};
  const crm = { mtg: 4, nw: null, calls: (+repRow.k_calls || +repRow.calls_per_day || 50), li: (+repRow.k_li || +repRow.linkedin_per_day || 10) };
  const pick = (o, k) => (o && o[k] !== undefined && o[k] !== null && o[k] !== '') ? +o[k] : undefined;
  return ym => {
    const m = (doc.months || {})[ym] || {}, b = doc.base || {};
    const r = {};
    for (const k of ['mtg', 'nw', 'calls', 'li']) r[k] = pick(m, k) ?? pick(b, k) ?? crm[k];
    return r;
  };
}

// ---------------------------------------------------------------- notes: when a call back was asked for
const WD = ['sunday','monday','tuesday','wednesday','thursday','friday','saturday'];
const MON3 = ['jan','feb','mar','apr','may','jun','jul','aug','sep','oct','nov','dec'];
function parseWhen(note, last) {
  const n = note.toLowerCase();
  if (/after (an|1|one) hour|in an? hour|later today|this afternoon|after \d{1,2} ?(am|pm|o.?clock)|after lunch(?! tomorrow)/.test(n) && !/tomorrow/.test(n)) return last;
  if (/tomorrow/.test(n)) return nextWork(last);
  let m = n.match(/(\d{1,2})(?:st|nd|rd|th)? (?:of )?(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*/) || n.match(/(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]* (\d{1,2})(?:st|nd|rd|th)?\b/);
  if (m) {
    const first = /\d/.test(m[1]); const day = +(first ? m[1] : m[2]), mon = MON3.indexOf(first ? m[2] : m[1]);
    if (day >= 1 && day <= 31) { const y = last.getUTCFullYear(); let d = new Date(Date.UTC(y, mon, day)); if (d < last) d = new Date(Date.UTC(y + 1, mon, day)); return d; }
  }
  m = n.match(/\b(monday|tuesday|wednesday|thursday|friday)\b/);
  if (m) { let d = add(last, 1); while (WD[d.getUTCDay()] !== m[1]) d = add(d, 1); return d; }
  if (/next week/.test(n)) { let d = add(last, 1); while (d.getUTCDay() !== 1) d = add(d, 1); return d; }
  return null;
}
const RX = {
  callback: /call(ing)? ?back|callback|tomorrow|after \d|after lunch|in an? hour|after (an|1|one) hour|later today|this afternoon/i,
  email: /e-?mail|send (the|an|some)|drop (an|n|a)/i,
  thinking: /discuss|speak (to|with) (the )?(team|md|partner|boss|director|colleague)|let you know|revert|get back|will check|be in touch|think about/i,
  referral: /speak to [A-Z][a-z]+|ask for|she handles|he handles|handles (the )?outsourc|deals with outsourc/,
  later: /january|new year|february|march|after (the )?christmas|after (the )?deadline|next year/i,
  sent: /^\s*(dropped|sent) (an? |n )?(follow up )?e-?mail/i,
  notReady: /not looking|dont have|don.t have|no work|not proceed|already outsource|not need|dont need/i,
};
const OUTW = { in: 5, cb: 4, mtg: 4, dm: 3, em: 1, gk: 0, vm: 0, na: 0 };
function dueOf(r, note, last, D) {
  const said = parseWhen(note, last);
  const list = [r.follow_up, r.rem_due].filter(Boolean).map(pd).filter(x => x >= add(D, -30));
  if (said && said >= last && said >= add(D, -30)) list.push(said);
  return { said, due: list.sort((a, b) => a - b)[0] || null };
}
function afterTime(note) { const t = note.match(/after (\d{1,2})(?:[.:](\d\d))? ?(am|pm)?/i); return t ? `, after ${t[1]}${t[2] ? ':' + t[2] : ''}${t[3] ? t[3].toLowerCase() : ''} UK` : ''; }

function rankFollowups(rows, asOf) {
  const D = pd(asOf), R = nextWork(D), seen = new Set(), out = [];
  for (const r of rows || []) {
    if (seen.has(r.id)) continue; seen.add(r.id);
    const note = String(r.notes || '').trim(), last = pd(r.last_at), ago = Math.round((D - last) / DAY);
    const { said, due } = dueOf(r, note, last, D);
    const n7 = +r.n7 || 0;
    const sig = { callback: RX.callback.test(note), email: RX.email.test(note) && !RX.sent.test(note), thinking: RX.thinking.test(note), referral: RX.referral.test(note), later: RX.later.test(note), sent: RX.sent.test(note) };
    const dm = ['dm', 'in', 'cb', 'mtg'].includes(r.outcome);
    let s = OUTW[r.outcome] ?? 0;
    if (sig.callback) s += 3; if (sig.email) s += 2; if (sig.thinking) s += 2; if (sig.referral) s += 2; if (sig.sent) s -= 1;
    s += ago <= 1 ? 3 : ago <= 3 ? 2 : ago <= 7 ? 1 : ago > 14 ? -1 : 0;
    if (due && due <= R) s += 3;
    if (due && due > addWork(R, 3)) s -= 3;
    if (sig.later && !(due && due <= R)) s -= 5;
    if (+r.good_lead) s += 2;
    const over = n7 >= 5; if (over) s -= 2;
    const status = !due ? 'No date' : due < R ? 'Overdue' : +due === +R ? 'Due today' : 'Coming up';
    const overdue = due && due < R ? Math.round((R - due) / DAY) : 0;
    let act;
    if (over) act = `Called ${n7} times in 7 days: email instead, then leave it a week.`;
    else if (due && due > R && (sig.callback || said)) act = `Call ${fmtD(due)}${afterTime(note)}.`;
    else if (sig.callback && ago <= 2) act = `Call today${afterTime(note)}.`;
    else if (sig.referral) act = 'Call today and ask for the person named in the note.';
    else if (sig.email && dm) act = `Email today, then call ${fmtD(addWork(R, 2))}.`;
    else if (sig.email) act = `Email today, then call ${fmtD(addWork(R, 2))} to reach the decision maker.`;
    else if (sig.thinking) act = 'Call today to ask what they decided.';
    else if (sig.sent) act = 'Call to check they got the email.';
    else act = 'Call today, 9 to 10am UK.';
    if (overdue) act = `Overdue ${overdue} day${overdue > 1 ? 's' : ''}: ` + act[0].toLowerCase() + act.slice(1);
    out.push(Object.assign({}, r, { score: s, status, due: due ? ymd(due) : null, ago, n7, act, dm, over }));
  }
  return out.sort((a, b) => b.score - a.score || String(b.last_at).localeCompare(String(a.last_at)));
}
function rankStage(rows, asOf) {
  const D = pd(asOf), R = nextWork(D), seen = new Set(), out = [];
  for (const r of rows || []) {
    if (seen.has(r.id)) continue; seen.add(r.id);
    const note = String(r.notes || '').trim(), last = pd(r.last_at), ago = Math.round((D - last) / DAY);
    const { due } = dueOf(r, note, last, D);
    const n7 = +r.n7 || 0;
    let act;
    if (n7 >= 5) act = `Called ${n7} times in 7 days: stop calling, email two meeting slots.`;
    else if (due && due < R) act = `Overdue since ${fmtShort(due)}: call today${afterTime(note)}.`;
    else if (due && +due === +R) act = `Call today${afterTime(note)}.`;
    else if (due) act = `Call ${fmtD(due)}.`;
    else if (RX.later.test(note)) act = 'Parked till the new year: set a reminder.';
    else if (RX.notReady.test(note)) act = 'Not ready: move back to Lead, try again in 3 months.';
    else if (ago > 30) act = 'Gone quiet: call this week and set a follow-up date.';
    else act = 'No follow-up date: set one.';
    const active = ago <= 30 || !!(due && due <= addWork(R, 10));
    const status = due && due < R ? 'Overdue' : due && +due === +R ? 'Due today' : due ? 'Coming up' : 'No date';
    out.push(Object.assign({}, r, { ago, due: due ? ymd(due) : null, n7, act, active, status }));
  }
  return out.sort((a, b) => (b.stage === 'Proposal') - (a.stage === 'Proposal') || String(b.last_at).localeCompare(String(a.last_at)));
}

// ---------------------------------------------------------------- SQL (read-only, for the Ditechfs MCP run_query tool)
const okId = s => /^[A-Za-z0-9_-]{1,40}$/.test(String(s));
const okDate = s => /^\d{4}-\d{2}-\d{2}$/.test(String(s));
const REPS_SQL = "SELECT r.id, r.name, r.status, r.calls_per_day, r.meetings_month, r.linkedin_per_day, k.rep_id AS k_rep, k.calls_per_day AS k_calls, k.meetings_month AS k_mtg, k.linkedin_per_day AS k_li, k.leads_month AS k_leads FROM reps r LEFT JOIN (SELECT kt.rep_id, kt.calls_per_day, kt.meetings_month, kt.linkedin_per_day, kt.leads_month FROM kpi_targets kt JOIN financial_years fy ON fy.id=kt.fy_id WHERE fy.status='active') k ON k.rep_id=r.id OR k.rep_id IS NULL";
function sqls(rep, from, to) {
  if (!okId(rep) || !okDate(from) || !okDate(to)) throw new Error('Bad rep or date');
  const D = pd(to), F = pd(from), next = ymd(add(D, 1)), fy = ymd(fyStart(D));
  const dayFrom = ymd(new Date(Math.min(+F, +monthBounds(D)[0])));
  const d7 = ymd(add(D, -6)), d21 = ymd(add(D, -21));
  const CTE = "WITH fc AS (SELECT firm_id, MIN(logged_at) AS first_at FROM calls WHERE firm_id IS NOT NULL GROUP BY firm_id), fm AS (SELECT firm_id, MIN(logged_at) AS first_mtg FROM calls WHERE outcome='mtg' AND firm_id IS NOT NULL GROUP BY firm_id) ";
  const J = " FROM calls c LEFT JOIN fc ON fc.firm_id=c.firm_id LEFT JOIN fm ON fm.firm_id=c.firm_id WHERE c.rep_id='" + rep + "'";
  const CNT = "COUNT(DISTINCT CASE WHEN fc.first_at=c.logged_at THEN c.firm_id END) AS new_firms, COUNT(DISTINCT CASE WHEN c.outcome='mtg' AND fm.first_mtg=c.logged_at THEN c.firm_id END) AS fresh, SUM(c.outcome='mtg') AS mtg";
  const ACT = "SUM(c.type IN ('call','followup')) AS calls, COUNT(DISTINCT CASE WHEN c.type IN ('call','followup') THEN c.firm_id END) AS firms, SUM(c.type IN ('call','followup') AND c.outcome IN ('dm','in','cb','mtg','ni')) AS dm, SUM(c.type IN ('call','followup') AND c.outcome='gk') AS gk, SUM(c.type='linkedin') AS linkedin, SUM(c.type='email') AS emails, ";
  const LAST = (since, extra) => `WITH l AS (SELECT firm_id, MAX(logged_at) AS last_at, SUM(logged_at >= '${d7}') AS n7 FROM calls WHERE rep_id='${rep}' AND firm_id IS NOT NULL AND logged_at >= '${since}' AND logged_at < '${next}' GROUP BY firm_id) SELECT f.id, f.name, f.stage, f.follow_up, f.good_lead, l.last_at, l.n7, c.contact_name, c.outcome, LEFT(c.notes,200) AS notes, (SELECT MIN(r.due_date) FROM reminders r WHERE r.firm_id=f.id AND r.done=0) AS rem_due FROM l JOIN firms f ON f.id=l.firm_id JOIN calls c ON c.firm_id=l.firm_id AND c.logged_at=l.last_at AND c.rep_id='${rep}' WHERE ${extra}`;
  return {
    months: CTE + "SELECT DATE_FORMAT(c.logged_at,'%Y-%m') AS ym, SUM(c.type IN ('call','followup')) AS calls, SUM(c.type='linkedin') AS linkedin, SUM(c.type='email') AS emails, " + CNT + J + ` AND c.logged_at >= '${fy}' AND c.logged_at < '${next}' GROUP BY ym`,
    days: CTE + "SELECT DATE(c.logged_at) AS d, " + ACT + CNT + J + ` AND c.logged_at >= '${dayFrom}' AND c.logged_at < '${next}' GROUP BY d`,
    period: CTE + "SELECT " + ACT + CNT + J + ` AND c.logged_at >= '${from}' AND c.logged_at < '${next}'`,
    follow: LAST(d21, "f.stage='Lead' AND c.outcome <> 'ni' AND (c.outcome IN ('dm','in','cb','em') OR LOWER(COALESCE(c.notes,'')) REGEXP 'email|call back|callback|discuss|speak to|send|tomorrow|next week|after') AND LOWER(COALESCE(c.notes,'')) NOT REGEXP 'not interested|no need|not looking|do not call|wrong number|in house|in-house|already have|dont outsource|don.t outsource|do everything|doing everything|already outsourc|have a setup|have everything|cannot be connected|not in use|not getting connected' LIMIT 300"),
    stage: LAST(fy, "f.stage IN ('Suspect','Proposal') LIMIT 200"),
  };
}
// The run_query tool answers "N row(s):\n[...]". Accepts that text, an array, or a tool result.
function rowsOf(x) {
  if (Array.isArray(x)) return x;
  if (x && typeof x === 'object') {
    if (Array.isArray(x.payload)) return x.payload;
    if (typeof x.payload === 'string') return rowsOf(x.payload);
    if (Array.isArray(x.content)) return rowsOf(x.content.filter(b => b.type === 'text').map(b => b.text).join('\n'));
  }
  const t = String(x || ''); const i = t.indexOf('[');
  if (i < 0) { if (/\b0 row|no row/i.test(t)) return []; const e = new Error(t.slice(0, 200) || 'Empty answer'); e.code = 'tool_error'; throw e; }
  return JSON.parse(t.slice(i, t.lastIndexOf(']') + 1));
}

// ---------------------------------------------------------------- model
const num = v => +v || 0;
function buildModel(o) {
  // o: { data:{months,days,period,follow,stage}, rep, repRow, from, to, targetsDoc }
  const D = pd(o.to), F = pd(o.from), d = o.data || {}, T = targetResolver(o.targetsDoc, o.repRow);
  const months = fyMonths(D), byM = {};
  (d.months || []).forEach(r => { byM[r.ym] = r; });
  const cur = months.findIndex(m => ymOf(m) === ymOf(D));
  const [ms, me] = monthBounds(D);
  const wdMonth = wdBetween(ms, me), wdDone = wdBetween(ms, D), wdLeft = wdMonth - wdDone;
  const frac = cur + (wdMonth ? wdDone / wdMonth : 1);
  const tg = months.map(m => T(ymOf(m)));
  const series = k => months.map((m, i) => i <= cur ? num((byM[ymOf(m)] || {})[k]) : null);
  const fresh = series('fresh'), calls = series('calls'), nw = series('new_firms'), li = series('linkedin');
  const cum = []; fresh.forEach((v, i) => { if (v != null) cum.push((cum[i - 1] || 0) + v); });
  const total = cum[cum.length - 1] || 0;
  const goalLine = [0]; tg.forEach((t, i) => goalLine.push(goalLine[i] + t.mtg));
  const goal = goalLine[12], left = Math.max(0, goal - total), monthsLeft = 12 - frac;
  const pace = goalLine[cur] + tg[cur].mtg * (wdMonth ? wdDone / wdMonth : 1);
  const callT = months.map((m, i) => { const [a, b] = monthBounds(m); return tg[i].calls * wdBetween(a, b); });
  const nwT = months.map((m, i) => tg[i].nw);
  const mtd = byM[ymOf(D)] || {};
  // the selected period
  const days = (d.days || []).filter(r => r.d >= ymd(F) && r.d <= ymd(D));
  const sum = k => days.reduce((a, r) => a + num(r[k]), 0);
  const per = (d.period && d.period[0]) || null;
  const P = {
    calls: per ? num(per.calls) : sum('calls'), firms: per ? num(per.firms) : sum('firms'), dm: per ? num(per.dm) : sum('dm'), gk: per ? num(per.gk) : sum('gk'),
    linkedin: per ? num(per.linkedin) : sum('linkedin'), emails: per ? num(per.emails) : sum('emails'), new_firms: per ? num(per.new_firms) : sum('new_firms'), fresh: per ? num(per.fresh) : sum('fresh'),
    wd: wdBetween(F, D), days: days.slice().sort((a, b) => a.d.localeCompare(b.d)),
  };
  const PT = { calls: 0, mtg: 0, nw: 0, li: 0, nwSet: true };
  for (let x = new Date(F); x <= D; x = add(x, 1)) {
    if (!isWork(x)) continue;
    const t = T(ymOf(x)), [a, b] = monthBounds(x), wm = wdBetween(a, b) || 1;
    PT.calls += t.calls; PT.li += t.li; PT.mtg += t.mtg / wm;
    if (t.nw == null) PT.nwSet = false; else PT.nw += t.nw / wm;
  }
  return { D, F, single: +D === +F, months, cur, wdMonth, wdDone, wdLeft, frac, tg, tgNow: tg[cur], fresh, calls, nw, li, cum, total, goal, goalLine, left, monthsLeft,
    need: monthsLeft > 0 ? left / monthsLeft : 0, rate: frac > 0 ? total / frac : 0, pace, callT, nwT, mtd, P, PT };
}
function proRows(m) {
  const t = m.tgNow;
  const row = (name, target, done) => {
    if (target == null) return { name, target: null, done, should: null, left: null, per: null, text: 'Set a target', ok: null };
    const should = target * m.wdDone / (m.wdMonth || 1), left = Math.max(0, target - done), per = m.wdLeft ? left / m.wdLeft : 0;
    const text = left === 0 ? 'Done for the month' : !m.wdLeft ? `Month ended ${Math.round(left)} short` : per < 1 ? `${per.toFixed(1)} a day: one every ${Math.max(1, Math.round(1 / per))} working days` : `${Math.ceil(per).toLocaleString('en-GB')} a day`;
    return { name, target, done, should, left, per, text, ok: done >= should };
  };
  return [row('Fresh meetings', t.mtg, num(m.mtd.fresh)), row('Calls', t.calls * m.wdMonth, num(m.mtd.calls)), row('LinkedIn messages', t.li * m.wdMonth, num(m.mtd.linkedin)), row('New companies reached', t.nw == null ? null : t.nw, num(m.mtd.new_firms))];
}

// ---------------------------------------------------------------- automatic summary
function autoSummary(m, top, stage, repName) {
  const out = [], P = m.P, PT = m.PT, fmt = n => Math.round(n).toLocaleString('en-GB');
  const when = m.single ? fmtD(m.D) : fmtRange(m.F, m.D);
  const callBit = `${fmt(P.calls)} calls against a target of ${fmt(PT.calls)}`;
  out.push(`${when}: ${callBit}, ${fmt(P.firms)} firms reached, ${fmt(P.dm)} decision makers and ${fmt(P.gk)} gatekeepers, ${fmt(P.new_firms)} new compan${P.new_firms === 1 ? 'y' : 'ies'}, ${P.fresh} fresh meeting${P.fresh === 1 ? '' : 's'}.` + (P.emails + P.linkedin === 0 ? ' No emails or LinkedIn messages logged.' : ''));
  const pr = proRows(m), mf = pr[0], mc = pr[1];
  const mon = MONTHS_LONG[m.D.getUTCMonth()];
  out.push(`${mon} so far: ${mf.done} of ${mf.target} fresh meetings` + (m.wdLeft ? ` with ${m.wdLeft} working day${m.wdLeft === 1 ? '' : 's'} left (${mf.text.toLowerCase()})` : '') + `; calls ${fmt(mc.done)} against ${fmt(mc.should)} expected by now.`);
  out.push(m.left > 0 && m.monthsLeft > 0 ? `Year: ${m.total} of ${m.goal} fresh meetings. ${m.total >= m.pace ? 'Ahead of' : 'Behind'} the target line (${Math.round(m.pace)} by now); needs ${m.need.toFixed(1)} a month from here, against ${m.rate.toFixed(1)} so far.` : `Year: ${m.total} of ${m.goal} fresh meetings.`);
  const firstN = (top || []).filter(r => !r.over).slice(0, 3).map(r => `${r.name.trim()} (${r.act[0].toLowerCase() + r.act.slice(1).replace(/\.$/, '')})`);
  if (firstN.length) out.push(`First calls for ${fmtD(nextWork(m.D))}: ${firstN.join('; ')}.`);
  const over = [...(top || []), ...(stage || [])].filter(r => +r.n7 >= 5).map(r => r.name.trim());
  if (over.length) out.push(`Called five or more times this week, switch to email: ${[...new Set(over)].slice(0, 5).join(', ')}.`);
  const st = (stage || []).filter(r => r.status === 'Overdue');
  if (st.length) out.push(`Meeting-stage firms overdue for a call: ${st.slice(0, 4).map(r => r.name.trim()).join(', ')}.`);
  return out.join('\n');
}

// ---------------------------------------------------------------- charts (SVG strings)
const PAL_MAIL = { ind: '#2B2F86', mut: '#62677A', ink: '#1D2030', rule: '#E3E4EA', soft: '#C9CCF0', bar: '#5B60C4', barlt: '#A9ADE6', grn: '#237A5C', grnlt: '#9FD3C0', red: '#B42318', halo: '#FFFFFF', F: 'Arial, Liberation Sans, DejaVu Sans, sans-serif' };
const escX = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmtN = n => Math.round(n).toLocaleString('en-GB');
function niceTop(v, steps) { const raw = Math.max(v, 1) / steps; const p = Math.pow(10, Math.floor(Math.log10(raw))); return [1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10].find(k => k * p >= raw - 1e-9) * p * steps; }
function axisMonths(m, X, y, P, bw) {
  return m.months.map((mm, i) => `<text x="${X(i).toFixed(1)}" y="${y}" text-anchor="middle" font-size="12" fill="${i <= m.cur ? P.ink : P.mut}" font-weight="${i === m.cur ? 700 : 400}">${bw < 34 ? MN[mm.getUTCMonth()][0] : MN[mm.getUTCMonth()]}</text>`).join('');
}
function wormSVG(m, W, H, P) {
  const nar = W < 560, L = 30, R = nar ? 70 : Math.min(130, W * .2), T = 16, B = 30, pw = W - L - R, ph = H - T - B, bw = pw / 12;
  const top = niceTop(Math.max(m.goal, m.total), 4);
  const X = i => L + (i + .5) * bw, Y = v => T + (1 - v / top) * ph, XF = f => L + f * bw;
  const s = [`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" font-family="${P.F}" role="img" aria-label="Fresh meetings chase: ${m.total} of ${m.goal}, ${Math.round(m.pace)} expected by now">`];
  for (let k = 0; k <= 4; k++) { const g = top * k / 4; s.push(`<line x1="${L}" x2="${L + pw}" y1="${Y(g).toFixed(1)}" y2="${Y(g).toFixed(1)}" stroke="${P.rule}"/><text x="${L - 8}" y="${(Y(g) + 4).toFixed(1)}" text-anchor="end" font-size="12" fill="${P.mut}">${Math.round(g)}</text>`); }
  s.push(axisMonths(m, X, H - 8, P, bw));
  m.fresh.forEach((v, i) => { if (v) { const y = Y(v); s.push(`<rect x="${(X(i) - 10).toFixed(1)}" y="${y.toFixed(1)}" width="20" height="${(Y(0) - y).toFixed(1)}" rx="2" fill="${P.soft}"/><text x="${X(i).toFixed(1)}" y="${(y - 5).toFixed(1)}" text-anchor="middle" font-size="11" font-weight="700" fill="${P.ind}">${v}</text>`); } });
  s.push(`<polyline points="${m.goalLine.map((g, k) => `${XF(k).toFixed(1)},${Y(g).toFixed(1)}`).join(' ')}" fill="none" stroke="${P.mut}" stroke-width="2" stroke-dasharray="6 5"/>`);
  const ex = XF(12) + 8;
  s.push(`<text x="${ex}" y="${(Y(m.goal) + 4).toFixed(1)}" font-size="12" fill="${P.mut}">${nar ? '' : 'Target '}${m.goal}</text>`);
  const pts = [[XF(0), Y(0)]]; m.cum.forEach((v, i) => pts.push([i < m.cur ? XF(i + 1) : XF(m.frac), Y(v)]));
  const [nx, ny] = pts[pts.length - 1];
  if (m.monthsLeft > 0) {
    s.push(`<line x1="${nx.toFixed(1)}" y1="${ny.toFixed(1)}" x2="${XF(12).toFixed(1)}" y2="${Y(m.goal).toFixed(1)}" stroke="${P.red}" stroke-width="2" stroke-dasharray="2 4"/>`);
    s.push(`<text x="${ex}" y="${(Y(m.goal) + 20).toFixed(1)}" font-size="12" fill="${P.red}">${nar ? 'Need' : 'Needed:'} ${m.need.toFixed(1)}</text><text x="${ex}" y="${(Y(m.goal) + 35).toFixed(1)}" font-size="12" fill="${P.red}">a month</text>`);
    const proj = m.total + m.rate * m.monthsLeft;
    s.push(`<line x1="${nx.toFixed(1)}" y1="${ny.toFixed(1)}" x2="${XF(12).toFixed(1)}" y2="${Y(proj).toFixed(1)}" stroke="${P.ind}" stroke-width="2" stroke-dasharray="1 5" stroke-linecap="round"/>`);
    s.push(`<text x="${ex}" y="${(Y(proj) + 4).toFixed(1)}" font-size="12" fill="${P.ind}">${nar ? 'Rate:' : 'At this rate:'} ${Math.round(proj)}</text>`);
  }
  s.push(`<polyline points="${pts.map(p => p.map(v => v.toFixed(1)).join(',')).join(' ')}" fill="none" stroke="${P.ind}" stroke-width="3.5" stroke-linejoin="round"/>`);
  pts.slice(1).forEach((p, i) => s.push(`<circle cx="${p[0].toFixed(1)}" cy="${p[1].toFixed(1)}" r="${i === pts.length - 2 ? 5 : 3}" fill="${P.ind}" stroke="${P.halo}" stroke-width="1.5"/>`));
  s.push(`<text x="${(nx - 10).toFixed(1)}" y="${(ny - 12).toFixed(1)}" text-anchor="end" font-size="13" font-weight="700" fill="${P.ind}" stroke="${P.halo}" stroke-width="4" paint-order="stroke">${m.total} now</text>`);
  s.push(`<circle cx="${nx.toFixed(1)}" cy="${Y(m.pace).toFixed(1)}" r="4" fill="${P.halo}" stroke="${P.mut}" stroke-width="2"/><text x="${(nx + 10).toFixed(1)}" y="${(Y(m.pace) + 4).toFixed(1)}" font-size="12" font-weight="600" fill="${P.mut}" stroke="${P.halo}" stroke-width="4" paint-order="stroke">${Math.round(m.pace)} by now</text>`);
  s.push('</svg>');
  return s.join('');
}
function barsSVG(m, vals, W, H, P, o) {
  const L = 48, R = 10, T = 18, B = 28, pw = W - L - R, ph = H - T - B, bw = pw / 12;
  const tmax = Math.max(...vals.filter(v => v != null), ...(o.targets || []).filter(v => v != null), 1);
  const top = niceTop(tmax * 1.05, 4);
  const X = i => L + (i + .5) * bw, Y = v => T + (1 - v / top) * ph, w = Math.min(34, bw * .62);
  const s = [`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" font-family="${P.F}" role="img" aria-label="${escX(o.aria)}">`];
  for (let k = 0; k <= 4; k++) { const g = top * k / 4; s.push(`<line x1="${L}" x2="${L + pw}" y1="${Y(g).toFixed(1)}" y2="${Y(g).toFixed(1)}" stroke="${P.rule}"/><text x="${L - 8}" y="${(Y(g) + 4).toFixed(1)}" text-anchor="end" font-size="12" fill="${P.mut}">${fmtN(g)}</text>`); }
  s.push(axisMonths(m, X, H - 8, P, bw));
  vals.forEach((v, i) => {
    if (v == null) return;
    const y = Y(v), h = Y(0) - y, curm = i === m.cur;
    s.push(`<rect x="${(X(i) - w / 2).toFixed(1)}" y="${y.toFixed(1)}" width="${w.toFixed(1)}" height="${Math.max(h, 0).toFixed(1)}" rx="3" fill="${curm ? o.lt : o.c}"/>`);
    if (bw > 30) s.push(h > 22 ? `<text x="${X(i).toFixed(1)}" y="${(y + 15).toFixed(1)}" text-anchor="middle" font-size="11" font-weight="600" fill="${curm ? P.ink : '#FFFFFF'}">${fmtN(v)}</text>` : `<text x="${X(i).toFixed(1)}" y="${(y - 5).toFixed(1)}" text-anchor="middle" font-size="11" font-weight="600" fill="${P.ink}">${fmtN(v)}</text>`);
  });
  (o.targets || []).forEach((t, i) => { if (t == null) return; const part = i === m.cur && o.partial != null; const tv = part ? o.partial : t; s.push(`<line x1="${(X(i) - w / 2 - 4).toFixed(1)}" x2="${(X(i) + w / 2 + 4).toFixed(1)}" y1="${Y(tv).toFixed(1)}" y2="${Y(tv).toFixed(1)}" stroke="${P.red}" stroke-width="2.5"${part ? ' stroke-dasharray="4 3"' : ''}/>`); });
  s.push('</svg>');
  return s.join('');
}
const callOpts = (m, P) => ({ c: P.bar, lt: P.barlt, targets: m.callT, partial: m.tgNow.calls * m.wdDone, aria: 'Calls each month with the monthly target' });
const newOpts = (m, P) => ({ c: P.grn, lt: P.grnlt, targets: m.nwT.some(v => v != null) ? m.nwT : null, partial: m.tgNow.nw != null ? m.tgNow.nw * m.wdDone / (m.wdMonth || 1) : null, aria: 'New companies reached each month' });
function mailCharts(m) {
  const W = 640, P = PAL_MAIL;
  return [
    { name: 'chase.png', svg: wormSVG(m, W, 300, P), w: W, h: 300 },
    { name: 'calls.png', svg: barsSVG(m, m.calls, W, 220, P, callOpts(m, P)), w: W, h: 220 },
    { name: 'new-companies.png', svg: barsSVG(m, m.nw, W, 220, P, newOpts(m, P)), w: W, h: 220 },
  ];
}

// ---------------------------------------------------------------- text bits shared by page and email
function chaseLead(m) {
  return m.left > 0 && m.monthsLeft > 0 ? `Needs ${m.left} more in ${m.monthsLeft.toFixed(1)} months: ${m.need.toFixed(1)} a month, against ${m.rate.toFixed(1)} a month so far.`
    : m.left === 0 ? 'Target for the year reached.' : `Year ended ${m.left} short.`;
}
function chaseStats(m) {
  const mf = num(m.mtd.fresh);
  return [
    ['r', 'Needed rate', m.need.toFixed(1), 'a month, to the end of March'],
    ['', 'Current rate', m.rate.toFixed(1), 'a month so far'],
    [m.total >= m.pace ? 'g' : 'a', 'Where the target says', String(Math.round(m.pace)), `by ${fmtShort(m.D)}`],
    [mf >= m.tgNow.mtg ? 'g' : 'a', `${MN[m.D.getUTCMonth()]} so far`, `${mf} of ${m.tgNow.mtg}`, `${m.wdLeft} working day${m.wdLeft === 1 ? '' : 's'} left`],
  ];
}
function callsNote(m) {
  const done = m.calls.slice(0, m.cur).reduce((a, b) => a + (b || 0), 0), tgt = m.callT.slice(0, m.cur).reduce((a, b) => a + b, 0);
  const hit = m.calls.slice(0, m.cur).filter((v, i) => v >= m.callT[i]).length;
  return `Red marks are each month's target (calls a working day × working days); the dashed one is the target so far this month. Full months: ${fmtN(done)} calls against ${fmtN(tgt)}, target hit in ${hit} of ${m.cur}.`;
}
function newNote(m) { return m.nwT.some(v => v != null) ? 'Red marks are the monthly target for new companies.' : 'No monthly target set yet: set one under Targets to add the red marks.'; }
function periodTiles(m) {
  const P = m.P, PT = m.PT, ok = (a, b) => a >= b ? 'good' : 'bad';
  return [
    ['Calls', fmtN(P.calls), `target ${fmtN(PT.calls)}${P.wd > 1 ? ` · ${(P.calls / (P.wd || 1)).toFixed(0)} a day` : ''}`, ok(P.calls, PT.calls)],
    ['Firms reached', fmtN(P.firms), 'different firms called', ''],
    ['Decision maker', fmtN(P.dm), `${fmtN(P.gk)} gatekeeper`, ''],
    ['Fresh meetings', String(P.fresh), `target ${PT.mtg < 3 ? PT.mtg.toFixed(1) : Math.round(PT.mtg)} for these days`, P.fresh >= PT.mtg ? 'good' : P.fresh ? '' : 'bad'],
    ['New companies', fmtN(P.new_firms), PT.nwSet ? `target ${fmtN(PT.nw)}` : 'first contact ever', PT.nwSet ? ok(P.new_firms, PT.nw) : ''],
    ['Emails · LinkedIn', `${P.emails} · ${P.linkedin}`, `LinkedIn target ${fmtN(PT.li)}`, P.emails + P.linkedin ? '' : 'bad'],
  ];
}
function reportTitle(m, repName) { return `${m.single ? 'Daily' : 'KPI'} report: ${repName}`; }
function subtitle(m) { return m.single ? `For ${fmtD(nextWork(m.D))} · figures for ${fmtLong(m.D)} · ${fyLabel(m.D)}` : `Period ${fmtRange(m.F, m.D)} (${m.P.wd} working days) · ${fyLabel(m.D)}`; }
function subjectFor(kind, m, repName) {
  const k = kind === 'weekly' ? 'Weekly KPI report' : kind === 'monthly' ? 'Monthly KPI report' : m.single ? 'Daily KPI report' : 'KPI report';
  return `${k}: ${repName} · ${m.single ? fmtD(nextWork(m.D)) : fmtRange(m.F, m.D)}`;
}

// ---------------------------------------------------------------- email (table layout, inline styles)
function emailHTML(o) {
  // o: { m, repName, top, stage, summary, summaryEdited, note, imgs:[cid or null x3] }
  const m = o.m, e = escX, S = 'font-family:Arial,Helvetica,sans-serif;color:#1D2030';
  const img = i => o.imgs && o.imgs[i] ? `<img src="${o.imgs[i]}" width="640" alt="" style="display:block;width:100%;max-width:640px;height:auto">` : '';
  const card = (title, sub, inner) => `<tr><td style="padding:0 0 14px"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#ffffff;border:1px solid #E3E4EA;border-radius:12px"><tr><td style="padding:18px 20px;${S}"><div style="font-size:17px;font-weight:700">${title}</div>${sub ? `<div style="font-size:13px;color:#62677A;margin-top:3px">${sub}</div>` : ''}<div style="margin-top:12px">${inner}</div></td></tr></table></td></tr>`;
  const th = (t, r) => `<th align="${r ? 'right' : 'left'}" style="background:#ECEEFB;font-size:11px;padding:8px;font-family:Arial,Helvetica,sans-serif;color:#2B2F86">${t}</th>`;
  const td = (t, x) => `<td style="padding:8px;border-top:1px solid #E3E4EA;font-size:13px;vertical-align:top;${S};${x || ''}">${t}</td>`;
  const para = t => e(t).split('\n').map(l => `<p style="margin:0 0 8px;font-size:14px;line-height:1.5;${S}">${l}</p>`).join('');
  const pr = proRows(m).map(r => `<tr>${td(`<b>${e(r.name)}</b>`)}${td(r.target == null ? 'Not set' : fmtN(r.target), 'text-align:right')}${td(fmtN(r.done), 'text-align:right;font-weight:700;color:' + (r.ok === false ? '#B42318' : '#1D2030'))}${td(r.should == null ? '–' : fmtN(r.should), 'text-align:right')}${td(r.left == null ? '–' : fmtN(r.left), 'text-align:right')}${td(e(r.text), 'font-weight:700')}</tr>`).join('');
  const tiles = periodTiles(m).map(([a, b, c, cl]) => `<td align="center" width="16%" style="padding:8px 4px;border:1px solid #E3E4EA;${S}"><div style="font-size:11px;color:#62677A">${e(a)}</div><div style="font-size:21px;font-weight:800;color:${cl === 'good' ? '#237A5C' : cl === 'bad' ? '#B42318' : '#1D2030'}">${e(b)}</div><div style="font-size:10px;color:#62677A">${e(c)}</div></td>`).join('');
  const stats = chaseStats(m).map(([c, a, b, d]) => `<td style="background:${c === 'r' ? '#FDECEA' : c === 'g' ? '#E6F4EE' : c === 'a' ? '#FDF1D6' : '#ECEEFB'};border-radius:8px;padding:8px 10px;${S}"><div style="font-size:11px;color:#62677A">${e(a)}</div><div style="font-size:18px;font-weight:800">${e(b)}</div><div style="font-size:10px;color:#62677A">${e(d)}</div></td>`).join('');
  const top = (o.top || []).slice(0, 10).map((r, i) => `<tr>${td(`<b style="color:#2B2F86">${i + 1}</b>`)}${td(`<b>${e(r.name)}</b><br><span style="color:#62677A;font-size:12px">${e(r.contact_name || '')}</span>`)}${td(`<span style="color:#62677A;font-size:12px">${e(ukTime(r.last_at))}</span><br>${e(r.notes || '')}`)}${td(`<b>${e(r.act)}</b>`)}</tr>`).join('');
  const st = (o.stage || []).filter(r => r.active).slice(0, 12).map(r => `<tr>${td(`<b>${e(r.name)}</b><br><span style="color:#62677A;font-size:12px">${e(r.contact_name || '')}</span>`)}${td(e(r.stage))}${td(`<span style="color:#62677A;font-size:12px">${e(ukTime(r.last_at))}</span><br>${e(r.notes || '')}`)}${td(`<b>${e(r.act)}</b>`)}</tr>`).join('');
  const tbl = (heads, rows) => `<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>${heads.map(h => th(h[0], h[1])).join('')}</tr>${rows || `<tr>${td('None')}</tr>`}</table>`;
  const noteBlock = o.note ? card('Note from the head of presales', '', para(o.note)) : '';
  const html = `<!DOCTYPE html><html><head><meta charset="utf-8"></head><body style="margin:0;background:#F1F1F3"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#F1F1F3"><tr><td align="center" style="padding:20px 10px"><table role="presentation" width="680" cellpadding="0" cellspacing="0" style="max-width:680px;width:100%">
<tr><td style="padding:0 0 14px"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#2B2F86;border-radius:12px"><tr><td style="padding:20px 22px;font-family:Arial,Helvetica,sans-serif;color:#ffffff"><div style="font-size:14px;font-weight:700">DiTech FAO · Presales CRM</div><div style="font-size:24px;font-weight:800;margin-top:6px">${e(reportTitle(m, o.repName))}</div><div style="font-size:13px;color:#D9DBF3;margin-top:4px">${e(subtitle(m))}</div></td></tr></table></td></tr>
${card(o.summaryEdited ? 'Summary and feedback' : 'Summary', o.summaryEdited ? 'Written by the head of presales' : 'Written automatically from the CRM', para(o.summary || ''))}
${noteBlock}
${card(m.single ? 'The day' : 'The period', e(m.single ? fmtLong(m.D) : `${fmtRange(m.F, m.D)}, ${m.P.wd} working days`), `<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>${tiles}</tr></table>`)}
${card(`The chase: <span style="color:#2B2F86">${m.total} / ${m.goal}</span> fresh meetings`, e(chaseLead(m)), `<table role="presentation" width="100%" cellpadding="0" cellspacing="6"><tr>${stats}</tr></table>${img(0)}`)}
${card('Calls each month', e(callsNote(m)), img(1))}
${card('New companies reached each month', e(newNote(m)), img(2))}
${card(`${MONTHS_LONG[m.D.getUTCMonth()]}: what is needed, pro rata`, e(`${m.wdDone} of ${m.wdMonth} working days gone, ${m.wdLeft} left.`), tbl([['Measure'], ['Target', 1], ['Done', 1], ['By now', 1], ['To do', 1], ['Each day left']], pr))}
${card(`Top 10 follow-ups for ${e(fmtD(nextWork(m.D)))}`, 'Lead-stage firms, ranked. Times are UK.', tbl([['#'], ['Firm'], ['Last contact'], ['What to do']], top))}
${card('At meeting stage (active)', 'Suspect and Proposal firms contacted in the last 30 days.', tbl([['Firm'], ['Stage'], ['Last said'], ['Next step']], st))}
<tr><td style="padding:4px 6px 20px;font-size:12px;color:#62677A;font-family:Arial,Helvetica,sans-serif">Live version with filters: <a href="${escX(pageUrl())}" style="color:#2B2F86">${escX(pageUrl())}</a></td></tr>
</table></td></tr></table></body></html>`;
  const text = `${reportTitle(m, o.repName)}\n${subtitle(m)}\n\n${o.summary || ''}\n${o.note ? `\nNote from the head of presales:\n${o.note}\n` : ''}\nTop follow-ups:\n` + (o.top || []).slice(0, 10).map((r, i) => `${i + 1}. ${r.name}: ${r.act}`).join('\n') + `\n\nLive version: ${pageUrl()}`;
  return { html, text };
}
// Which edited summary / note applies to an email for this period.
// An edited summary is used only for the report whose last day it was written for, and only once.
function noteFor(noteDoc, toYmd) {
  const n = noteDoc || {};
  const edited = n.summary && n.summaryFor === toYmd && !n.summaryUsedAt ? String(n.summary) : null;
  const note = n.note && n.noteMode === 'keep' ? String(n.note) : (n.note && n.noteMode === 'once' && !n.noteUsedAt ? String(n.note) : null);
  return { edited, note };
}

G.KPI = { DAY, MN, MONTHS_LONG, BANK, pageUrl, setPageBase, PAL_MAIL, ymd, ymOf, pd, add, isWork, addWork, nextWork, prevWork, wdBetween, monthBounds, fyStart, fyMonths, fyLabel,
  fmtD, fmtShort, fmtLong, fmtRange, ukTime, periodFor, targetResolver, parseWhen, rankFollowups, rankStage, okId, okDate, REPS_SQL, sqls, rowsOf, buildModel, proRows,
  autoSummary, niceTop, wormSVG, barsSVG, callOpts, newOpts, mailCharts, chaseLead, chaseStats, callsNote, newNote, periodTiles, reportTitle, subtitle, subjectFor, emailHTML, noteFor, escX, fmtN, num };
})(typeof globalThis !== 'undefined' ? globalThis : this);
