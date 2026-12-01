/**
 * Read-only data for the AI assistant. Every function works inside the caller's scope, computed by the SAME rule as
 * the manager portal (getScope in lib/api/context.ts): super admins and org-wide viewers see every project; managers
 * see the projects they are on, created, lead, or whose account they manage. People are those on in-scope projects.
 * Anything outside the scope is reported as "not found", never described. Nothing here writes.
 */
import { getScope, today, weekStart, addDays, type ApiCtx, type Scope } from '@/lib/api/context';
import { normalizeStatus } from '@/lib/task-rules';
import { assigneeIdsByTask } from '@/lib/task-assignees';

/* eslint-disable @typescript-eslint/no-explicit-any */
export class OutOfScope extends Error {
  constructor(what: string) { super(`${what} not found among the projects and people you can see`); }
}

export interface AiScope extends Scope { people: Set<string> }

const MAX_ROWS = 15;
const HIGH = ['urgent', 'high'];
const isDone = (status: string | null) => normalizeStatus(status) === 'done';

/** The caller's projects (manager portal rule) and the people on them. */
export async function loadScope(ctx: ApiCtx): Promise<AiScope> {
  const scope = await getScope(ctx);
  const people = new Set<string>([ctx.userId]);
  if (scope.all) {
    const { data } = await ctx.admin.from('user_profiles').select('id, is_client');
    for (const p of (data || []) as any[]) if (!p.is_client) people.add(p.id);
  } else if (scope.projectIds.length) {
    const [members, projects] = await Promise.all([
      ctx.admin.from('project_assignments').select('user_id').in('project_id', scope.projectIds).is('removed_at', null),
      ctx.admin.from('projects').select('assigned_user_id, created_by').in('id', scope.projectIds),
    ]);
    for (const m of (members.data || []) as any[]) people.add(m.user_id);
    for (const p of (projects.data || []) as any[]) { if (p.assigned_user_id) people.add(p.assigned_user_id); if (p.created_by) people.add(p.created_by); }
  }
  return { ...scope, people };
}

async function names(ctx: ApiCtx, ids: Iterable<string>): Promise<Map<string, string>> {
  const list = [...new Set([...ids].filter(Boolean))];
  if (!list.length) return new Map();
  const { data } = await ctx.admin.from('user_profiles').select('id, name').in('id', list);
  return new Map(((data || []) as any[]).map((p) => [p.id, p.name || 'Team member']));
}

async function projectsIn(ctx: ApiCtx, scope: AiScope) {
  if (!scope.projectIds.length) return [] as any[];
  const { data } = await ctx.admin.from('projects')
    .select('id, name, status, priority, start_date, end_date, estimated_hours, assigned_user_id, archived_at')
    .in('id', scope.projectIds).is('archived_at', null);
  return (data || []) as any[];
}

async function tasksIn(ctx: ApiCtx, projectIds: string[]) {
  if (!projectIds.length) return [] as any[];
  const { data } = await ctx.admin.from('tasks')
    .select('id, name, status, priority, due_date, project_id, parent_task_id, assigned_to, updated_at, estimated_hours, completed_at')
    .in('project_id', projectIds).limit(5000);
  return (data || []) as any[];
}

/** Project progress as the rest of the app shows it: done top-level tasks / top-level tasks. */
export function projectProgress(tasks: any[]): number {
  const top = tasks.filter((t) => !t.parent_task_id);
  return top.length ? Math.round((top.filter((t) => isDone(t.status)).length / top.length) * 100) : 0;
}

/** Share of the schedule already elapsed (0-100), or null without both dates. */
function elapsedPercent(start: string | null, end: string | null, on: string): number | null {
  if (!start || !end) return null;
  const s = Date.parse(start.slice(0, 10)); const e = Date.parse(end.slice(0, 10)); const n = Date.parse(on);
  if (!(e > s)) return null;
  return Math.max(0, Math.min(100, Math.round(((n - s) / (e - s)) * 100)));
}
const daysBetween = (a: string, b: string) => Math.round((Date.parse(b.slice(0, 10)) - Date.parse(a.slice(0, 10))) / 864e5);

function people(map: Map<string, string[]>, task: any): string[] {
  return map.get(task.id) || (task.assigned_to ? [task.assigned_to] : []);
}

// ---------------------------------------------------------------------------------------------------------------
export async function find(ctx: ApiCtx, scope: AiScope, query: string) {
  const words = query.toLowerCase().split(/\s+/).filter((w) => w.length > 1);
  const matches = (name: string) => { const n = (name || '').toLowerCase(); return words.length > 0 && words.every((w) => n.includes(w)); };
  const projects = (await projectsIn(ctx, scope)).filter((p) => matches(p.name)).slice(0, 5).map((p) => ({ id: p.id, name: p.name }));
  const nameMap = await names(ctx, scope.people);
  const persons = [...nameMap.entries()].filter(([, n]) => matches(n)).slice(0, 5).map(([id, name]) => ({ id, name }));
  const tasks = (await tasksIn(ctx, scope.projectIds)).filter((t) => matches(t.name)).slice(0, 5).map((t) => ({ id: t.id, name: t.name, project_id: t.project_id }));
  return { projects, people: persons, tasks };
}

export async function projectSummary(ctx: ApiCtx, scope: AiScope, projectId: string) {
  if (!scope.projectIds.includes(projectId)) throw new OutOfScope('That project was');
  const t = today();
  const [p, tasksRes, ms, risks, team, hours] = await Promise.all([
    ctx.admin.from('projects').select('id, name, status, priority, start_date, end_date, estimated_hours, assigned_user_id').eq('id', projectId).maybeSingle(),
    ctx.admin.from('tasks').select('id, name, status, priority, due_date, parent_task_id, assigned_to, updated_at').eq('project_id', projectId),
    ctx.admin.from('milestones').select('id, name, date, status, completed_at').eq('project_id', projectId).order('date'),
    ctx.admin.from('project_issues').select('id, title, content, severity').eq('project_id', projectId).eq('kind', 'risk').neq('status', 'resolved'),
    ctx.admin.from('project_assignments').select('user_id').eq('project_id', projectId).is('removed_at', null),
    ctx.admin.from('time_entries').select('hours_logged').eq('project_id', projectId),
  ]);
  const project = p.data as any;
  if (!project) throw new OutOfScope('That project was');
  const tasks = (tasksRes.data || []) as any[];
  const byTask = await assigneeIdsByTask(ctx.admin, tasks.map((x) => x.id));
  const counts: Record<string, number> = {};
  for (const x of tasks) counts[normalizeStatus(x.status)] = (counts[normalizeStatus(x.status)] || 0) + 1;
  const overdue = tasks.filter((x) => !isDone(x.status) && x.due_date && x.due_date.slice(0, 10) < t)
    .sort((a, b) => a.due_date.localeCompare(b.due_date));
  const milestones = (ms.data || []) as any[];
  const doneMs = milestones.filter((m) => m.completed_at || m.status === 'completed' || m.status === 'done');
  const pendingMs = milestones.filter((m) => !doneMs.includes(m));
  const nm = await names(ctx, [project.assigned_user_id, ...overdue.slice(0, 5).flatMap((x) => people(byTask, x))]);
  return {
    project: { id: project.id, name: project.name, status: project.status, priority: project.priority, start_date: project.start_date, end_date: project.end_date, manager: nm.get(project.assigned_user_id) || null },
    progress_percent: projectProgress(tasks),
    schedule_elapsed_percent: elapsedPercent(project.start_date, project.end_date, t),
    days_left: project.end_date ? daysBetween(t, project.end_date) : null,
    tasks: { total: tasks.length, by_status: counts, overdue: overdue.length, unassigned_open: tasks.filter((x) => !isDone(x.status) && people(byTask, x).length === 0).length },
    overdue_tasks: overdue.slice(0, 5).map((x) => ({ id: x.id, name: x.name, due_date: x.due_date, priority: x.priority, assignees: people(byTask, x).map((id) => nm.get(id) || 'Team member') })),
    milestones: {
      done: doneMs.length, pending: pendingMs.length,
      overdue: pendingMs.filter((m) => m.date && m.date.slice(0, 10) < t).map((m) => ({ name: m.name, date: m.date })),
      next: pendingMs.find((m) => m.date && m.date.slice(0, 10) >= t) ? { name: pendingMs.find((m) => m.date.slice(0, 10) >= t).name, date: pendingMs.find((m) => m.date.slice(0, 10) >= t).date } : null,
    },
    open_risks: ((risks.data || []) as any[]).map((r) => ({ title: r.title || String(r.content || '').slice(0, 80), severity: r.severity })),
    team_size: new Set(((team.data || []) as any[]).map((m) => m.user_id)).size,
    hours: { logged: Math.round(((hours.data || []) as any[]).reduce((s, e) => s + Number(e.hours_logged || 0), 0) * 10) / 10, estimated: project.estimated_hours != null ? Number(project.estimated_hours) : null },
  };
}

export const TASK_FILTERS = ['overdue', 'due_today', 'due_week', 'blocked', 'in_progress', 'unassigned', 'awaiting_review', 'stale', 'high_priority', 'open'] as const;
export type TaskFilter = (typeof TASK_FILTERS)[number];

export async function taskList(ctx: ApiCtx, scope: AiScope, args: { filter: TaskFilter; project_id?: string; person_id?: string }) {
  if (args.project_id && !scope.projectIds.includes(args.project_id)) throw new OutOfScope('That project was');
  if (args.person_id && !scope.people.has(args.person_id)) throw new OutOfScope('That person was');
  const t = today(); const weekEnd = addDays(t, 7); const staleBefore = addDays(t, -7);
  const all = await tasksIn(ctx, args.project_id ? [args.project_id] : scope.projectIds);
  const byTask = await assigneeIdsByTask(ctx.admin, all.map((x) => x.id));
  let blockedParts = new Set<string>();
  if (args.filter === 'blocked' && all.length) {
    const { data } = await ctx.admin.from('task_assignees').select('task_id').eq('status', 'blocked').in('task_id', all.map((x) => x.id));
    blockedParts = new Set(((data || []) as any[]).map((r) => r.task_id));
  }
  const due = (x: any) => (x.due_date ? x.due_date.slice(0, 10) : null);
  const test: Record<TaskFilter, (x: any) => boolean> = {
    overdue: (x) => !!due(x) && due(x)! < t,
    due_today: (x) => due(x) === t,
    due_week: (x) => !!due(x) && due(x)! >= t && due(x)! <= weekEnd,
    blocked: (x) => ['on_hold', 'changes_requested'].includes(normalizeStatus(x.status)) || blockedParts.has(x.id),
    in_progress: (x) => normalizeStatus(x.status) === 'in_progress',
    unassigned: (x) => people(byTask, x).length === 0,
    awaiting_review: (x) => normalizeStatus(x.status) === 'review',
    stale: (x) => String(x.updated_at || '').slice(0, 10) < staleBefore,
    high_priority: (x) => HIGH.includes(x.priority),
    open: () => true,
  };
  const rows = all
    .filter((x) => !isDone(x.status))
    .filter((x) => !args.person_id || people(byTask, x).includes(args.person_id))
    .filter(test[args.filter])
    .sort((a, b) => (due(a) || '9999').localeCompare(due(b) || '9999') || HIGH.indexOf(b.priority) - HIGH.indexOf(a.priority));
  const projects = new Map((await projectsIn(ctx, scope)).map((p) => [p.id, p.name]));
  const nm = await names(ctx, rows.slice(0, MAX_ROWS).flatMap((x) => people(byTask, x)));
  return {
    filter: args.filter, total: rows.length,
    tasks: rows.slice(0, MAX_ROWS).map((x) => ({
      id: x.id, name: x.name, project_id: x.project_id, project: projects.get(x.project_id) || 'Project',
      status: normalizeStatus(x.status), priority: x.priority, due_date: due(x),
      assignees: people(byTask, x).map((id) => nm.get(id) || 'Team member'),
    })),
  };
}

export async function deadlines(ctx: ApiCtx, scope: AiScope, args: { days?: number; project_id?: string }) {
  if (args.project_id && !scope.projectIds.includes(args.project_id)) throw new OutOfScope('That project was');
  const days = Math.min(Math.max(args.days || 7, 1), 90);
  const t = today(); const end = addDays(t, days);
  const ids = args.project_id ? [args.project_id] : scope.projectIds;
  if (!ids.length) return { days, from: t, to: end, tasks: [], milestones: [], projects: [] };
  const [tasks, ms, projects] = await Promise.all([
    tasksIn(ctx, ids),
    ctx.admin.from('milestones').select('id, name, date, status, completed_at, project_id').in('project_id', ids).gte('date', t).lte('date', end).order('date'),
    projectsIn(ctx, scope),
  ]);
  const pname = new Map(projects.map((p) => [p.id, p.name]));
  const byTask = await assigneeIdsByTask(ctx.admin, tasks.map((x) => x.id));
  const dueTasks = tasks.filter((x) => !isDone(x.status) && x.due_date && x.due_date.slice(0, 10) >= t && x.due_date.slice(0, 10) <= end)
    .sort((a, b) => a.due_date.localeCompare(b.due_date));
  const nm = await names(ctx, dueTasks.slice(0, MAX_ROWS).flatMap((x) => people(byTask, x)));
  return {
    days, from: t, to: end,
    tasks: dueTasks.slice(0, MAX_ROWS).map((x) => ({ id: x.id, name: x.name, project_id: x.project_id, project: pname.get(x.project_id) || 'Project', due_date: x.due_date.slice(0, 10), priority: x.priority, assignees: people(byTask, x).map((id) => nm.get(id) || 'Team member') })),
    tasks_total: dueTasks.length,
    milestones: ((ms.data || []) as any[]).filter((m) => !m.completed_at && m.status !== 'completed' && m.status !== 'done').map((m) => ({ name: m.name, date: m.date, project_id: m.project_id, project: pname.get(m.project_id) || 'Project' })),
    projects: projects.filter((p) => ids.includes(p.id) && p.end_date && p.end_date.slice(0, 10) >= t && p.end_date.slice(0, 10) <= end && p.status !== 'complete').map((p) => ({ id: p.id, name: p.name, end_date: p.end_date })),
  };
}

export async function overview(ctx: ApiCtx, scope: AiScope) {
  const t = today(); const weekEnd = addDays(t, 7);
  const projects = await projectsIn(ctx, scope);
  const ids = projects.map((p) => p.id);
  const [tasks, risks] = await Promise.all([
    tasksIn(ctx, ids),
    ids.length ? ctx.admin.from('project_issues').select('project_id, severity').in('project_id', ids).eq('kind', 'risk').neq('status', 'resolved') : Promise.resolve({ data: [] }),
  ]);
  const byProject = new Map<string, any[]>();
  for (const x of tasks) byProject.set(x.project_id, [...(byProject.get(x.project_id) || []), x]);
  const statusCounts: Record<string, number> = {};
  for (const p of projects) statusCounts[p.status || 'planning'] = (statusCounts[p.status || 'planning'] || 0) + 1;
  const done = tasks.filter((x) => isDone(x.status)).length;
  const open = tasks.filter((x) => !isDone(x.status));
  // Risk rules: each flag carries its reason (no flag without data behind it)
  const atRisk = projects.filter((p) => p.status !== 'complete').map((p) => {
    const pt = byProject.get(p.id) || [];
    const reasons: string[] = [];
    if (p.end_date && p.end_date.slice(0, 10) < t) reasons.push(`past its end date (${p.end_date.slice(0, 10)})`);
    const overdueHigh = pt.filter((x) => !isDone(x.status) && x.due_date && x.due_date.slice(0, 10) < t && HIGH.includes(x.priority)).length;
    if (overdueHigh) reasons.push(`${overdueHigh} overdue high-priority task${overdueHigh > 1 ? 's' : ''}`);
    const severe = ((risks.data || []) as any[]).filter((r) => r.project_id === p.id && ['high', 'critical'].includes(r.severity)).length;
    if (severe) reasons.push(`${severe} open high or critical risk${severe > 1 ? 's' : ''}`);
    const progress = projectProgress(pt); const elapsed = elapsedPercent(p.start_date, p.end_date, t);
    if (elapsed != null && pt.length && elapsed - progress >= 25) reasons.push(`${progress}% done with ${elapsed}% of the schedule gone`);
    return { id: p.id, name: p.name, reasons, progress_percent: progress };
  }).filter((r) => r.reasons.length).sort((a, b) => b.reasons.length - a.reasons.length);
  return {
    projects: { total: projects.length, by_status: statusCounts, active: projects.filter((p) => p.status !== 'complete').length, overdue: projects.filter((p) => p.status !== 'complete' && p.end_date && p.end_date.slice(0, 10) < t).length },
    tasks: { total: tasks.length, open: open.length, done, completion_rate_percent: tasks.length ? Math.round((done / tasks.length) * 100) : 0, overdue: open.filter((x) => x.due_date && x.due_date.slice(0, 10) < t).length, due_this_week: open.filter((x) => x.due_date && x.due_date.slice(0, 10) >= t && x.due_date.slice(0, 10) <= weekEnd).length },
    at_risk: atRisk.slice(0, 8),
    at_risk_total: atRisk.length,
    scope: scope.all ? 'organisation' : 'your projects',
  };
}

export async function personWorkload(ctx: ApiCtx, scope: AiScope, personId: string) {
  if (!scope.people.has(personId)) throw new OutOfScope('That person was');
  const t = today(); const ws = weekStart();
  const all = await tasksIn(ctx, scope.projectIds);
  const byTask = await assigneeIdsByTask(ctx.admin, all.map((x) => x.id));
  const mine = all.filter((x) => people(byTask, x).includes(personId));
  const open = mine.filter((x) => !isDone(x.status));
  const [entries, avail, nm] = await Promise.all([
    ctx.admin.from('time_entries').select('hours_logged').eq('user_id', personId).gte('entry_date', ws).lte('entry_date', addDays(ws, 6)),
    ctx.admin.from('user_availability').select('available_hours').eq('user_id', personId).eq('week_start_date', ws).maybeSingle(),
    names(ctx, [personId]),
  ]);
  const projects = new Map((await projectsIn(ctx, scope)).map((p) => [p.id, p.name]));
  const perProject: Record<string, number> = {};
  for (const x of open) perProject[projects.get(x.project_id) || 'Project'] = (perProject[projects.get(x.project_id) || 'Project'] || 0) + 1;
  const estimate = open.reduce((s, x) => s + Number(x.estimated_hours || 0), 0);
  return {
    person: { id: personId, name: nm.get(personId) || 'Team member' },
    open_tasks: open.length,
    overdue: open.filter((x) => x.due_date && x.due_date.slice(0, 10) < t).length,
    in_review: open.filter((x) => normalizeStatus(x.status) === 'review').length,
    high_priority_open: open.filter((x) => HIGH.includes(x.priority)).length,
    open_estimate_hours: Math.round(estimate * 10) / 10,
    tasks_without_estimate: open.filter((x) => x.estimated_hours == null).length,
    hours_logged_this_week: Math.round(((entries.data || []) as any[]).reduce((s, e) => s + Number(e.hours_logged || 0), 0) * 10) / 10,
    available_hours_this_week: (avail.data as any)?.available_hours != null ? Number((avail.data as any).available_hours) : 40,
    availability_is_default: (avail.data as any)?.available_hours == null,
    open_by_project: perProject,
    completed_last_30_days: mine.filter((x) => isDone(x.status) && x.completed_at && x.completed_at.slice(0, 10) >= addDays(t, -30)).length,
    next_due: open.filter((x) => x.due_date).sort((a, b) => a.due_date.localeCompare(b.due_date)).slice(0, 5)
      .map((x) => ({ id: x.id, name: x.name, project_id: x.project_id, project: projects.get(x.project_id) || 'Project', due_date: x.due_date.slice(0, 10), status: normalizeStatus(x.status) })),
  };
}
