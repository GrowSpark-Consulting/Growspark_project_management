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
    .select('id, name, status, priority, due_date, project_id, parent_task_id, assigned_to, updated_at, created_at, estimated_hours, completed_at')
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
  // Risk rules: the same rule set as project_risks (each flag carries its reason)
  const atRisk = (await riskReport(ctx, projects, tasks, (risks.data || []) as any[])).filter((r) => r.reasons.length);
  return {
    projects: { total: projects.length, by_status: statusCounts, active: projects.filter((p) => p.status !== 'complete').length, overdue: projects.filter((p) => p.status !== 'complete' && p.end_date && p.end_date.slice(0, 10) < t).length },
    tasks: { total: tasks.length, open: open.length, done, completion_rate_percent: tasks.length ? Math.round((done / tasks.length) * 100) : 0, overdue: open.filter((x) => x.due_date && x.due_date.slice(0, 10) < t).length, due_this_week: open.filter((x) => x.due_date && x.due_date.slice(0, 10) >= t && x.due_date.slice(0, 10) <= weekEnd).length },
    at_risk: atRisk.slice(0, 8).map((r) => ({ id: r.id, name: r.name, reasons: r.reasons, progress_percent: r.progress_percent, level: r.level })),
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

// ---------------------------------------------------------------------------------------------------------------
// Phase 2: risks, timeline, recent activity, dependencies
// ---------------------------------------------------------------------------------------------------------------
const STALE_BLOCKED_DAYS = 5;

/**
 * The risk rules, per project. A project is at risk only when at least one rule fires, and every flag says why:
 * past its end date; overdue tasks (high-priority ones counted apart); progress well behind the schedule elapsed;
 * a milestone due within 7 days with tasks due by then still open; tasks on hold for more than 5 days; high-priority
 * work with nobody assigned; tasks waiting on late dependencies; people blocked on their part; open high or critical
 * risks logged in the project.
 */
async function riskReport(ctx: ApiCtx, projects: any[], tasks: any[], risks: any[]) {
  const t = today(); const week = addDays(t, 7); const staleBefore = addDays(t, -STALE_BLOCKED_DAYS);
  const ids = projects.map((p) => p.id);
  const taskIds = tasks.map((x) => x.id);
  const [ms, deps, parts, byTask] = await Promise.all([
    ids.length ? ctx.admin.from('milestones').select('project_id, name, date, status, completed_at').in('project_id', ids).gte('date', t).lte('date', week) : Promise.resolve({ data: [] }),
    taskIds.length ? ctx.admin.from('task_dependencies').select('task_id, depends_on_task_id').in('task_id', taskIds) : Promise.resolve({ data: [] }),
    taskIds.length ? ctx.admin.from('task_assignees').select('task_id').eq('status', 'blocked').in('task_id', taskIds) : Promise.resolve({ data: [] }),
    assigneeIdsByTask(ctx.admin, taskIds),
  ]);
  const taskById = new Map(tasks.map((x) => [x.id, x]));
  const blockedParts = new Set(((parts.data || []) as any[]).map((r) => r.task_id));
  return projects.filter((p) => p.status !== 'complete').map((p) => {
    const pt = tasks.filter((x) => x.project_id === p.id);
    const open = pt.filter((x) => !isDone(x.status));
    const reasons: string[] = [];
    let score = 0;
    const add = (weight: number, reason: string) => { score += weight; reasons.push(reason); };
    if (p.end_date && p.end_date.slice(0, 10) < t) add(3, `past its end date (${p.end_date.slice(0, 10)})`);
    const overdue = open.filter((x) => x.due_date && x.due_date.slice(0, 10) < t);
    const overdueHigh = overdue.filter((x) => HIGH.includes(x.priority)).length;
    if (overdueHigh) add(2, `${overdueHigh} overdue high-priority task${overdueHigh > 1 ? 's' : ''}`);
    if (overdue.length - overdueHigh > 0) add(1, `${overdue.length - overdueHigh} other overdue task${overdue.length - overdueHigh > 1 ? 's' : ''}`);
    const progress = projectProgress(pt); const elapsed = elapsedPercent(p.start_date, p.end_date, t);
    if (elapsed != null && pt.length && elapsed - progress >= 25) add(2, `${progress}% done with ${elapsed}% of the schedule gone`);
    for (const m of ((ms.data || []) as any[]).filter((m) => m.project_id === p.id && !m.completed_at && m.status !== 'completed' && m.status !== 'done')) {
      const before = open.filter((x) => x.due_date && x.due_date.slice(0, 10) <= m.date.slice(0, 10)).length;
      if (before) add(1, `milestone "${m.name}" is due ${m.date.slice(0, 10)} with ${before} task${before > 1 ? 's' : ''} due by then still open`);
    }
    const stuck = open.filter((x) => ['on_hold'].includes(normalizeStatus(x.status)) && String(x.updated_at || '').slice(0, 10) < staleBefore).length;
    if (stuck) add(1, `${stuck} task${stuck > 1 ? 's' : ''} on hold for more than ${STALE_BLOCKED_DAYS} days`);
    const unassignedHigh = open.filter((x) => HIGH.includes(x.priority) && people(byTask, x).length === 0).length;
    if (unassignedHigh) add(1, `${unassignedHigh} high-priority task${unassignedHigh > 1 ? 's' : ''} with nobody assigned`);
    const waiting = ((deps.data || []) as any[]).filter((d) => {
      const task = taskById.get(d.task_id); const dep = taskById.get(d.depends_on_task_id);
      return task && task.project_id === p.id && !isDone(task.status) && dep && !isDone(dep.status) && dep.due_date && dep.due_date.slice(0, 10) < t;
    }).length;
    if (waiting) add(1, `${waiting} task${waiting > 1 ? 's' : ''} waiting on late dependencies`);
    const blocked = open.filter((x) => blockedParts.has(x.id)).length;
    if (blocked) add(1, `${blocked} task${blocked > 1 ? 's' : ''} where someone reported a blocker`);
    const severe = risks.filter((r) => r.project_id === p.id && ['high', 'critical'].includes(r.severity)).length;
    if (severe) add(2, `${severe} open high or critical risk${severe > 1 ? 's' : ''} logged`);
    return { id: p.id, name: p.name, level: score >= 4 ? 'high' : score >= 2 ? 'medium' : score > 0 ? 'low' : 'none', score, reasons, progress_percent: progress };
  }).sort((a, b) => b.score - a.score);
}

export async function projectRisks(ctx: ApiCtx, scope: AiScope, projectId?: string) {
  if (projectId && !scope.projectIds.includes(projectId)) throw new OutOfScope('That project was');
  const projects = (await projectsIn(ctx, scope)).filter((p) => !projectId || p.id === projectId);
  const ids = projects.map((p) => p.id);
  const [tasks, risks] = await Promise.all([
    tasksIn(ctx, ids),
    ids.length ? ctx.admin.from('project_issues').select('project_id, severity').in('project_id', ids).eq('kind', 'risk').neq('status', 'resolved') : Promise.resolve({ data: [] }),
  ]);
  const report = await riskReport(ctx, projects, tasks, (risks.data || []) as any[]);
  return { projects: report.filter((r) => projectId || r.reasons.length).slice(0, 12), checked: report.length, at_risk: report.filter((r) => r.reasons.length).length };
}

export async function projectTimeline(ctx: ApiCtx, scope: AiScope, projectId: string) {
  if (!scope.projectIds.includes(projectId)) throw new OutOfScope('That project was');
  const t = today();
  const [p, tasksRes, ms] = await Promise.all([
    ctx.admin.from('projects').select('id, name, status, start_date, end_date').eq('id', projectId).maybeSingle(),
    ctx.admin.from('tasks').select('id, name, status, priority, start_date, due_date, parent_task_id, completed_at').eq('project_id', projectId),
    ctx.admin.from('milestones').select('id, name, date, status, completed_at').eq('project_id', projectId).order('date'),
  ]);
  const project = p.data as any;
  if (!project) throw new OutOfScope('That project was');
  const tasks = (tasksRes.data || []) as any[];
  const top = tasks.filter((x) => !x.parent_task_id);
  const remaining = top.filter((x) => !isDone(x.status)).length;
  const doneRecently = top.filter((x) => isDone(x.status) && x.completed_at && x.completed_at.slice(0, 10) >= addDays(t, -14)).length;
  // Projection from the last 14 days' pace; none without recent completions (never invented)
  const projected = remaining === 0 ? t : doneRecently > 0 ? addDays(t, Math.ceil(remaining / (doneRecently / 14))) : null;
  const milestones = ((ms.data || []) as any[]).map((m) => {
    const done = !!m.completed_at || m.status === 'completed' || m.status === 'done';
    return { name: m.name, date: String(m.date).slice(0, 10), state: done ? 'done' : String(m.date).slice(0, 10) < t ? 'overdue' : 'upcoming', completed_at: m.completed_at ? String(m.completed_at).slice(0, 10) : null };
  });
  const dated = tasks.filter((x) => x.due_date).map((x) => x.due_date.slice(0, 10)).sort();
  return {
    project: { id: project.id, name: project.name, status: project.status, start_date: project.start_date?.slice(0, 10) || null, end_date: project.end_date?.slice(0, 10) || null },
    days_left: project.end_date ? daysBetween(t, project.end_date) : null,
    schedule_elapsed_percent: elapsedPercent(project.start_date, project.end_date, t),
    progress_percent: projectProgress(tasks),
    milestones,
    tasks_remaining: remaining, tasks_done_last_14_days: doneRecently,
    projected_finish: projected,
    projected_after_end: !!(projected && project.end_date && projected > project.end_date.slice(0, 10)),
    last_task_due: dated.length ? dated[dated.length - 1] : null,
    next_task_deadlines: tasks.filter((x) => !isDone(x.status) && x.due_date && x.due_date.slice(0, 10) >= t).sort((a, b) => a.due_date.localeCompare(b.due_date)).slice(0, 5).map((x) => ({ id: x.id, name: x.name, due_date: x.due_date.slice(0, 10), priority: x.priority })),
  };
}

const ACTION_TEXT: Record<string, string> = {
  created: 'created', status_changed: 'changed status', assigned: 'reassigned', priority_changed: 'changed priority', progress_updated: 'updated progress',
  review_submitted: 'submitted for review', review_approved: 'approved', changes_requested: 'requested changes', reopened: 'reopened',
  assignee_added: 'added a person to', assignee_removed: 'removed a person from', report_updated: 'reported on',
};

export async function recentActivity(ctx: ApiCtx, scope: AiScope, args: { days?: number; project_id?: string }) {
  if (args.project_id && !scope.projectIds.includes(args.project_id)) throw new OutOfScope('That project was');
  const days = Math.min(Math.max(args.days || 7, 1), 31);
  const since = addDays(today(), -days);
  const ids = args.project_id ? [args.project_id] : scope.projectIds;
  if (!ids.length) return { days, since, counts: {}, completed: 0, created: 0, updates: 0, latest: [] };
  const [act, updates] = await Promise.all([
    ctx.admin.from('task_activity').select('task_id, project_id, actor_id, action, from_value, to_value, created_at').in('project_id', ids).gte('created_at', `${since}T00:00:00Z`).order('created_at', { ascending: false }).limit(500),
    ctx.admin.from('project_updates').select('id').in('project_id', ids).gte('created_at', `${since}T00:00:00Z`),
  ]);
  const rows = (act.data || []) as any[];
  const counts: Record<string, number> = {};
  for (const r of rows) counts[ACTION_TEXT[r.action] || r.action] = (counts[ACTION_TEXT[r.action] || r.action] || 0) + 1;
  const latest = rows.slice(0, 12);
  const [tasks, nm, projects] = await Promise.all([
    latest.length ? ctx.admin.from('tasks').select('id, name, project_id').in('id', [...new Set(latest.map((r) => r.task_id))]) : Promise.resolve({ data: [] }),
    names(ctx, latest.map((r) => r.actor_id)),
    projectsIn(ctx, scope),
  ]);
  const taskName = new Map(((tasks.data || []) as any[]).map((x) => [x.id, x.name]));
  const pname = new Map(projects.map((p) => [p.id, p.name]));
  return {
    days, since,
    counts,
    completed: rows.filter((r) => r.action === 'review_approved' || (r.action === 'status_changed' && r.to_value === 'done')).length,
    created: rows.filter((r) => r.action === 'created').length,
    updates: (updates.data || []).length,
    latest: latest.map((r) => ({
      when: String(r.created_at).slice(0, 16).replace('T', ' '), who: nm.get(r.actor_id) || 'Someone', action: ACTION_TEXT[r.action] || r.action,
      task_id: r.task_id, task: taskName.get(r.task_id) || 'a task', project_id: r.project_id, project: pname.get(r.project_id) || 'Project',
      change: ['status_changed', 'priority_changed', 'progress_updated'].includes(r.action) ? `${r.from_value ?? ''} -> ${r.to_value ?? ''}` : null,
    })),
  };
}

export async function blockingDependencies(ctx: ApiCtx, scope: AiScope, projectId?: string) {
  if (projectId && !scope.projectIds.includes(projectId)) throw new OutOfScope('That project was');
  const t = today();
  const tasks = await tasksIn(ctx, projectId ? [projectId] : scope.projectIds);
  const byId = new Map(tasks.map((x) => [x.id, x]));
  const open = tasks.filter((x) => !isDone(x.status));
  if (!open.length) return { waiting: [], total: 0 };
  const { data } = await ctx.admin.from('task_dependencies').select('task_id, depends_on_task_id').in('task_id', open.map((x) => x.id));
  const projects = new Map((await projectsIn(ctx, scope)).map((p) => [p.id, p.name]));
  const waiting = ((data || []) as any[])
    .map((d) => ({ task: byId.get(d.task_id), dep: byId.get(d.depends_on_task_id) }))
    .filter((w) => w.task && w.dep && !isDone(w.dep.status))
    .map(({ task, dep }) => ({
      task_id: task.id, task: task.name, project_id: task.project_id, project: projects.get(task.project_id) || 'Project',
      waiting_on_id: dep.id, waiting_on: dep.name, waiting_on_status: normalizeStatus(dep.status), waiting_on_due: dep.due_date ? dep.due_date.slice(0, 10) : null,
      late: !!(dep.due_date && dep.due_date.slice(0, 10) < t),
    }))
    .sort((a, b) => Number(b.late) - Number(a.late) || String(a.waiting_on_due || '9999').localeCompare(String(b.waiting_on_due || '9999')));
  return { waiting: waiting.slice(0, MAX_ROWS), total: waiting.length };
}

// ---------------------------------------------------------------------------------------------------------------
// Phase 3: team intelligence
// ---------------------------------------------------------------------------------------------------------------
/**
 * Workload rules (each state says why):
 *   overloaded   3 or more overdue tasks, or open estimated work over twice this week's available hours, or more
 *                hours logged this week than available
 *   has capacity no overdue tasks, at most 3 open tasks and open estimated work under half of this week's hours
 * Available hours come from the person's availability for this week, else the app's default of 40.
 */
async function departmentsOf(ctx: ApiCtx, userIds: string[]): Promise<Map<string, Array<{ id: string; name: string }>>> {
  const out = new Map<string, Array<{ id: string; name: string }>>();
  if (!userIds.length) return out;
  const [roles, direct] = await Promise.all([
    ctx.admin.from('user_roles').select('user_id, roles!user_roles_role_id_fkey(department_id)').in('user_id', userIds),
    ctx.admin.from('department_members').select('user_id, department_id').in('user_id', userIds),
  ]);
  const pairs: Array<[string, string]> = [];
  for (const r of (roles.data || []) as any[]) { const role = Array.isArray(r.roles) ? r.roles[0] : r.roles; if (role?.department_id) pairs.push([r.user_id, role.department_id]); }
  for (const r of (direct.data || []) as any[]) if (r.department_id) pairs.push([r.user_id, r.department_id]);
  const deptIds = [...new Set(pairs.map(([, d]) => d))];
  const { data: depts } = deptIds.length ? await ctx.admin.from('departments').select('id, name').in('id', deptIds) : { data: [] };
  const dname = new Map(((depts || []) as any[]).map((d) => [d.id, d.name]));
  for (const [u, d] of pairs) {
    const list = out.get(u) || [];
    if (!list.some((x) => x.id === d) && dname.has(d)) list.push({ id: d, name: dname.get(d) });
    out.set(u, list);
  }
  return out;
}

export async function teamWorkload(ctx: ApiCtx, scope: AiScope, args: { project_id?: string; department_id?: string; sort?: 'load' | 'capacity' | 'overdue'; limit?: number }) {
  if (args.project_id && !scope.projectIds.includes(args.project_id)) throw new OutOfScope('That project was');
  const t = today(); const ws = weekStart();
  let ids = [...scope.people];
  if (args.project_id) {
    const [m, p] = await Promise.all([
      ctx.admin.from('project_assignments').select('user_id').eq('project_id', args.project_id).is('removed_at', null),
      ctx.admin.from('projects').select('assigned_user_id').eq('id', args.project_id).maybeSingle(),
    ]);
    const onProject = new Set<string>([...((m.data || []) as any[]).map((r) => r.user_id), (p.data as any)?.assigned_user_id].filter(Boolean));
    ids = ids.filter((id) => onProject.has(id));
  }
  if (!ids.length) return { people: [], total: 0, overloaded: 0, with_capacity: 0 };
  const [profiles, tasks, entries, avail, depts] = await Promise.all([
    ctx.admin.from('user_profiles').select('id, name, is_client, is_active').in('id', ids),
    tasksIn(ctx, args.project_id ? [args.project_id] : scope.projectIds),
    ctx.admin.from('time_entries').select('user_id, hours_logged').in('user_id', ids).gte('entry_date', ws).lte('entry_date', addDays(ws, 6)),
    ctx.admin.from('user_availability').select('user_id, available_hours').in('user_id', ids).eq('week_start_date', ws),
    departmentsOf(ctx, ids),
  ]);
  const byTask = await assigneeIdsByTask(ctx.admin, tasks.map((x) => x.id));
  const open = tasks.filter((x) => !isDone(x.status));
  const logged = new Map<string, number>(); for (const e of (entries.data || []) as any[]) logged.set(e.user_id, (logged.get(e.user_id) || 0) + Number(e.hours_logged || 0));
  const available = new Map<string, number>(((avail.data || []) as any[]).map((a) => [a.user_id, Number(a.available_hours)]));
  let rows = ((profiles.data || []) as any[]).filter((p) => !p.is_client && p.is_active !== false).map((p) => {
    const mine = open.filter((x) => people(byTask, x).includes(p.id));
    const overdue = mine.filter((x) => x.due_date && x.due_date.slice(0, 10) < t).length;
    const estimate = Math.round(mine.reduce((s2, x) => s2 + Number(x.estimated_hours || 0), 0) * 10) / 10;
    const hours = Math.round((logged.get(p.id) || 0) * 10) / 10;
    const avail = available.get(p.id) ?? 40;
    const reasons: string[] = [];
    if (overdue >= 3) reasons.push(`${overdue} overdue tasks`);
    if (avail > 0 && estimate > 2 * avail) reasons.push(`${estimate}h of open work against ${avail}h available this week`);
    if (hours > avail) reasons.push(`${hours}h logged this week, more than the ${avail}h available`);
    const capacity = !reasons.length && overdue === 0 && mine.length <= 3 && estimate < avail / 2;
    return {
      id: p.id, name: p.name || 'Team member', departments: (depts.get(p.id) || []).map((d) => d.name),
      department_ids: (depts.get(p.id) || []).map((d) => d.id),
      open_tasks: mine.length, overdue, high_priority: mine.filter((x) => HIGH.includes(x.priority)).length,
      in_review: mine.filter((x) => normalizeStatus(x.status) === 'review').length,
      open_estimate_hours: estimate, without_estimate: mine.filter((x) => x.estimated_hours == null).length,
      logged_this_week: hours, available_this_week: avail, availability_is_default: !available.has(p.id),
      state: reasons.length ? 'overloaded' : capacity ? 'has capacity' : 'normal', reasons,
    };
  });
  if (args.department_id) rows = rows.filter((r) => r.department_ids.includes(args.department_id!));
  const rank = (r: any) => (r.state === 'overloaded' ? 0 : r.state === 'normal' ? 1 : 2);
  if (args.sort === 'capacity') rows.sort((a, b) => rank(b) - rank(a) || a.open_estimate_hours - b.open_estimate_hours || a.open_tasks - b.open_tasks);
  else if (args.sort === 'overdue') rows.sort((a, b) => b.overdue - a.overdue || b.open_tasks - a.open_tasks);
  else rows.sort((a, b) => rank(a) - rank(b) || b.overdue - a.overdue || b.open_estimate_hours - a.open_estimate_hours);
  return {
    people: rows.slice(0, args.limit || MAX_ROWS).map(({ department_ids: _d, ...r }) => r),
    total: rows.length,
    overloaded: rows.filter((r) => r.state === 'overloaded').length,
    with_capacity: rows.filter((r) => r.state === 'has capacity').length,
  };
}

export async function departmentWorkload(ctx: ApiCtx, scope: AiScope) {
  // every person in scope (same rules as team_workload), not only the first rows
  const full = (await teamWorkload(ctx, scope, { limit: 100000 })).people;
  const groups = new Map<string, { name: string; people: number; open: number; overdue: number; overloaded: number; with_capacity: number; estimate: number }>();
  for (const r of full) {
    for (const d of r.departments.length ? r.departments : ['No department']) {
      const g = groups.get(d) || { name: d, people: 0, open: 0, overdue: 0, overloaded: 0, with_capacity: 0, estimate: 0 };
      g.people += 1; g.open += r.open_tasks; g.overdue += r.overdue; g.estimate += r.open_estimate_hours;
      if (r.state === 'overloaded') g.overloaded += 1; if (r.state === 'has capacity') g.with_capacity += 1;
      groups.set(d, g);
    }
  }
  const departments = [...groups.values()].map((g) => ({ ...g, estimate: Math.round(g.estimate * 10) / 10, open_per_person: g.people ? Math.round((g.open / g.people) * 10) / 10 : 0 }))
    .sort((a, b) => b.overloaded - a.overloaded || b.open_per_person - a.open_per_person);
  return { departments };
}


export async function performance(ctx: ApiCtx, scope: AiScope, args: { days?: number; person_id?: string }) {
  if (args.person_id && !scope.people.has(args.person_id)) throw new OutOfScope('That person was');
  const days = Math.min(Math.max(args.days || 30, 1), 365);
  const t = today(); const since = addDays(t, -days);
  const tasks = await tasksIn(ctx, scope.projectIds);
  const byTask = await assigneeIdsByTask(ctx.admin, tasks.map((x) => x.id));
  const done = tasks.filter((x) => isDone(x.status) && x.completed_at && x.completed_at.slice(0, 10) >= since);
  const open = tasks.filter((x) => !isDone(x.status));
  const ids = args.person_id ? [args.person_id] : [...scope.people];
  const nm = await names(ctx, ids);
  const { data: profiles } = await ctx.admin.from('user_profiles').select('id, is_client, is_active').in('id', ids);
  const staff = new Set(((profiles || []) as any[]).filter((p) => !p.is_client && p.is_active !== false).map((p) => p.id));
  const rows = ids.filter((id) => staff.has(id)).map((id) => {
    const mine = done.filter((x) => people(byTask, x).includes(id));
    const onTime = mine.filter((x) => !x.due_date || x.completed_at.slice(0, 10) <= x.due_date.slice(0, 10)).length;
    return {
      id, name: nm.get(id) || 'Team member', completed: mine.length, on_time: onTime, late: mine.length - onTime,
      on_time_percent: mine.length ? Math.round((onTime / mine.length) * 100) : null,
      overdue_now: open.filter((x) => people(byTask, x).includes(id) && x.due_date && x.due_date.slice(0, 10) < t).length,
    };
  }).sort((a, b) => b.completed - a.completed || (b.on_time_percent ?? -1) - (a.on_time_percent ?? -1));
  const totalDone = rows.reduce((s2, r) => s2 + r.completed, 0);
  const totalOnTime = rows.reduce((s2, r) => s2 + r.on_time, 0);
  return { days, since, people: rows.slice(0, MAX_ROWS), total_completed: totalDone, on_time_percent: totalDone ? Math.round((totalOnTime / totalDone) * 100) : null };
}

/** What a manager needs at a glance: counts, top risks, people needing attention, reviews waiting, this week's changes. */
export async function managerSummary(ctx: ApiCtx, scope: AiScope) {
  const [ov, risks, team, review, activity] = await Promise.all([
    overview(ctx, scope),
    projectRisks(ctx, scope),
    teamWorkload(ctx, scope, {}),
    taskList(ctx, scope, { filter: 'awaiting_review' }),
    recentActivity(ctx, scope, { days: 7 }),
  ]);
  return {
    scope: ov.scope,
    projects: ov.projects, tasks: ov.tasks,
    top_risks: risks.projects.slice(0, 3).map((p) => ({ name: p.name, level: p.level, reasons: p.reasons })),
    needs_attention: team.people.filter((p) => p.state === 'overloaded').slice(0, 5).map((p) => ({ name: p.name, reasons: p.reasons })),
    with_capacity: team.people.filter((p) => p.state === 'has capacity').slice(0, 5).map((p) => p.name),
    waiting_for_review: review.total,
    last_7_days: { created: activity.created, completed: activity.completed, changes: Object.values(activity.counts).reduce((a: number, b: any) => a + Number(b), 0) },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Phase 5: weekly report, project comparison
// ---------------------------------------------------------------------------------------------------------------
export async function weeklyReport(ctx: ApiCtx, scope: AiScope, args: { project_id?: string }) {
  if (args.project_id && !scope.projectIds.includes(args.project_id)) throw new OutOfScope('That project was');
  const t = today(); const since = addDays(t, -7); const next = addDays(t, 7);
  const ids = args.project_id ? [args.project_id] : scope.projectIds;
  const [tasks, projects, ms, risks] = await Promise.all([
    tasksIn(ctx, ids),
    projectsIn(ctx, scope),
    ids.length ? ctx.admin.from('milestones').select('name, date, status, completed_at, project_id').in('project_id', ids).gte('date', since).lte('date', next) : Promise.resolve({ data: [] }),
    projectRisks(ctx, scope, args.project_id),
  ]);
  const pname = new Map(projects.map((p) => [p.id, p.name]));
  const byTask = await assigneeIdsByTask(ctx.admin, tasks.map((x) => x.id));
  const done = tasks.filter((x) => isDone(x.status) && x.completed_at && x.completed_at.slice(0, 10) >= since).sort((a, b) => b.completed_at.localeCompare(a.completed_at));
  const created = tasks.filter((x) => x.created_at && String(x.created_at).slice(0, 10) >= since).length;
  const open = tasks.filter((x) => !isDone(x.status));
  const overdue = open.filter((x) => x.due_date && x.due_date.slice(0, 10) < t).sort((a, b) => a.due_date.localeCompare(b.due_date));
  const dueNext = open.filter((x) => x.due_date && x.due_date.slice(0, 10) >= t && x.due_date.slice(0, 10) <= next).sort((a, b) => a.due_date.localeCompare(b.due_date));
  const nm = await names(ctx, [...done.slice(0, 10), ...overdue.slice(0, 5), ...dueNext.slice(0, 8)].flatMap((x) => people(byTask, x)));
  const row = (x: any) => ({ id: x.id, name: x.name, project_id: x.project_id, project: pname.get(x.project_id) || 'Project', due_date: x.due_date ? x.due_date.slice(0, 10) : null, priority: x.priority, status: normalizeStatus(x.status), assignees: people(byTask, x).map((id) => nm.get(id) || 'Team member') });
  const milestones = ((ms.data || []) as any[]).map((m) => {
    const isComplete = !!m.completed_at || m.status === 'completed' || m.status === 'done';
    return { name: m.name, date: String(m.date).slice(0, 10), project: pname.get(m.project_id) || 'Project', state: isComplete ? 'done' : String(m.date).slice(0, 10) < t ? 'missed' : 'coming up' };
  });
  return {
    from: since, to: t, project: args.project_id ? pname.get(args.project_id) || null : null,
    completed_count: done.length, created_count: created, overdue_count: overdue.length, due_next_week_count: dueNext.length,
    completed: done.slice(0, 10).map(row), overdue: overdue.slice(0, 5).map(row), due_next_week: dueNext.slice(0, 8).map(row),
    milestones, top_risks: risks.projects.filter((p) => p.reasons.length).slice(0, 3).map((p) => ({ id: p.id, name: p.name, level: p.level, reasons: p.reasons })),
  };
}

export async function compareProjects(ctx: ApiCtx, scope: AiScope, projectIds: string[]) {
  const unique = [...new Set(projectIds)].slice(0, 4);
  for (const id of unique) if (!scope.projectIds.includes(id)) throw new OutOfScope('One of those projects was');
  const rows = await Promise.all(unique.map(async (id) => {
    const [summary, risk] = await Promise.all([projectSummary(ctx, scope, id), projectRisks(ctx, scope, id)]);
    const r = risk.projects[0];
    return {
      id, name: summary.project.name, status: summary.project.status, progress_percent: summary.progress_percent,
      schedule_elapsed_percent: summary.schedule_elapsed_percent, days_left: summary.days_left,
      tasks_total: summary.tasks.total, overdue: summary.tasks.overdue, unassigned_open: summary.tasks.unassigned_open,
      milestones_done: summary.milestones.done, milestones_pending: summary.milestones.pending, milestones_overdue: summary.milestones.overdue.length,
      open_risks: summary.open_risks.length, risk_level: r?.level || 'none', risk_reasons: r?.reasons || [],
      hours_logged: summary.hours.logged, hours_estimated: summary.hours.estimated, team_size: summary.team_size,
    };
  }));
  return { projects: rows };
}
