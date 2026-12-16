/* ── DiTech FAO — API client ──────────────────────────────── */

const API = '/api';

let _token = '';

export function setToken(t: string) { _token = t; }
export function getToken() { return _token; }

async function request<T = any>(url: string, opts: RequestInit = {}): Promise<T> {
  const res = await fetch(`${API}${url}`, {
    ...opts,
    headers: {
      'Content-Type': 'application/json',
      ...(_token ? { Authorization: `Bearer ${_token}` } : {}),
      ...(opts.headers || {}),
    },
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({ error: 'Request failed' }));
    throw new Error(body.error || `HTTP ${res.status}`);
  }
  return res.json();
}

/* ── Auth ── */
export const auth = {
  login: (email: string, password: string) =>
    request<{ token: string; user: any }>('/auth/login', {
      method: 'POST', body: JSON.stringify({ email, password }),
    }),
};

/* ── Firms ── */
export const firms = {
  getAll:     ()                              => request<any[]>('/firms'),
  create:     (f: any)                        => request('/firms',           { method: 'POST', body: JSON.stringify(f) }),
  update:     (id: string, f: any)            => request(`/firms/${id}`,     { method: 'PUT',  body: JSON.stringify(f) }),
  remove:     (id: string)                    => request(`/firms/${id}`,     { method: 'DELETE' }),
  bulkDelete: (ids: string[])                 => request('/firms/bulk-delete', { method: 'POST', body: JSON.stringify({ ids }) }),
  quickStage: (id: string, stage: string)     => request(`/firms/${id}/stage`, { method: 'PUT',  body: JSON.stringify({ stage }) }),
  bulkStage:  (ids: string[], stage: string)  => request('/firms/bulk-stage',  { method: 'POST', body: JSON.stringify({ ids, stage }) }),
  bulkAssign: (ids: string[], assigned_to: string) => request('/firms/bulk-assign', { method: 'POST', body: JSON.stringify({ ids, assigned_to }) }),
};

/* ── Calls ── */
export const calls = {
  getAll: ()                   => request<any[]>('/calls'),
  create: (c: any)             => request('/calls',       { method: 'POST',   body: JSON.stringify(c) }),
  update: (id: string, c: any) => request(`/calls/${id}`, { method: 'PUT',    body: JSON.stringify(c) }),
  remove: (id: string)         => request(`/calls/${id}`, { method: 'DELETE' }),
};

/* ── Reminders ── */
export const reminders = {
  getAll: ()                   => request<any[]>('/reminders'),
  create: (r: any)             => request('/reminders',       { method: 'POST',   body: JSON.stringify(r) }),
  update: (id: string, r: any) => request(`/reminders/${id}`, { method: 'PUT',    body: JSON.stringify(r) }),
  toggle: (id: string)         => request(`/reminders/${id}/toggle`, { method: 'PUT' }),
  remove: (id: string)         => request(`/reminders/${id}`, { method: 'DELETE' }),
};

/* ── Work Queue ── */
export const workQueue = {
  getAll:  ()                              => request<any[]>('/work-queue'),
  dismiss: (a: { firmId: string; firmName?: string; reason: string; notes?: string }) =>
    request<{ id: string }>('/work-queue', { method: 'POST', body: JSON.stringify(a) }),
  reopen:  (id: string)                    => request(`/work-queue/${id}`, { method: 'DELETE' }),
};

/* ── Follow-ups (new All Calls page) ── */
export interface HistoryEntry { at: string; by: string; text: string }
export const followups = {
  meta:      () => request<{ migrated: boolean; history: Record<string, HistoryEntry[]>; goodLeads: string[] }>('/followups/meta'),
  log:       (reminderId: string, text: string) =>
    request<HistoryEntry>(`/followups/reminders/${reminderId}/history`, { method: 'POST', body: JSON.stringify({ text }) }),
  goodLead:  (firmId: string, value: boolean) =>
    request(`/followups/firms/${firmId}/good-lead`, { method: 'PUT', body: JSON.stringify({ value }) }),
};

/* ── Reports tab (/reports) ── */
export const reports = {
  get:    (p: { from: string; to: string; rep?: string }) =>
    request<any>(`/reports?report=all&from=${p.from}&to=${p.to}&rep=${encodeURIComponent(p.rep || '')}`),
  reps:   () => request<any[]>('/reports?report=reps'),
  action: (body: Record<string, unknown>) =>
    request<any>('/reports/actions', { method: 'POST', body: JSON.stringify(body) }),
};

/* ── Daily KPI report (/daily-report) ── */
export const dailyReport = {
  reps:        () => request<{ reps: any[]; user: { name: string; role: string; viewAll: boolean; canEdit: boolean; repId: string | null }; today: string }>('/daily-report/reps'),
  get:         (p: { rep: string; from: string; to: string }) =>
    request<any>(`/daily-report?rep=${encodeURIComponent(p.rep)}&from=${p.from}&to=${p.to}`),
  saveTargets: (rep: string, doc: any) => request<any>(`/daily-report/targets/${encodeURIComponent(rep)}`, { method: 'PUT', body: JSON.stringify(doc) }),
  saveNote:    (rep: string, patch: any) => request<any>(`/daily-report/note/${encodeURIComponent(rep)}`, { method: 'PUT', body: JSON.stringify(patch) }),
  send:        (body: any) => request<any>('/daily-report/send', { method: 'POST', body: JSON.stringify(body) }),
  schedules:   (rep: string) => request<{ schedules: any[]; mail: { configured: boolean; from: string | null } }>(`/daily-report/schedules?rep=${encodeURIComponent(rep)}`),
  addSchedule: (body: any) => request<any>('/daily-report/schedules', { method: 'POST', body: JSON.stringify(body) }),
  stopSchedule:(id: string) => request<any>(`/daily-report/schedules/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  testSchedule:(id: string) => request<any>(`/daily-report/schedules/${encodeURIComponent(id)}/test`, { method: 'POST', body: JSON.stringify({ origin: window.location.origin }) }),
};

/* ── Admin ── */
export const admin = {
  getAll:       ()                                    => request<any>('/admin'),
  createUser:   (u: any)                              => request('/admin/users',   { method: 'POST',   body: JSON.stringify(u) }),
  updateUser:   (id: string, u: any)                  => request(`/admin/users/${id}`, { method: 'PUT', body: JSON.stringify(u) }),
  deleteUser:   (id: string)                          => request(`/admin/users/${id}`, { method: 'DELETE' }),
  createRep:    (r: any)                              => request('/admin/reps',    { method: 'POST',   body: JSON.stringify(r) }),
  updateRep:    (id: string, r: any)                  => request(`/admin/reps/${id}`,  { method: 'PUT', body: JSON.stringify(r) }),
  deleteRep:    (id: string)                          => request(`/admin/reps/${id}`,  { method: 'DELETE' }),
  createFY:     (fy: any)                             => request('/admin/financial-years',      { method: 'POST', body: JSON.stringify(fy) }),
  updateFY:     (id: string, fy: any)                 => request(`/admin/financial-years/${id}`, { method: 'PUT',  body: JSON.stringify(fy) }),
  activateFY:   (id: string)                          => request(`/admin/financial-years/${id}/activate`, { method: 'PUT' }),
  updateDropdowns:  (key: string, values: string[])   => request('/admin/dropdowns',  { method: 'PUT', body: JSON.stringify({ key, values }) }),
  updateRolePerms:  (role: string, perms: any)        => request('/admin/role-perms', { method: 'PUT', body: JSON.stringify({ role, perms }) }),
  updateSettings:   (settings: any)                   => request('/admin/settings',   { method: 'PUT', body: JSON.stringify(settings) }),
};

/* ── Audit ── */
export const audit = {
  getLogs: (params?: { limit?: number; offset?: number; action?: string; userId?: string }) => {
    const q = new URLSearchParams();
    if (params?.limit)  q.set('limit',  String(params.limit));
    if (params?.offset) q.set('offset', String(params.offset));
    if (params?.action) q.set('action', params.action);
    if (params?.userId) q.set('userId', params.userId);
    const qs = q.toString();
    return request<{ logs: any[]; total: number }>(`/audit${qs ? '?' + qs : ''}`);
  },
};
