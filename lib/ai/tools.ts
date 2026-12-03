/**
 * The assistant's tools: a fixed list of READ-ONLY functions. The model may only ask for these, by name, with
 * arguments checked here; each runs inside the caller's scope (lib/ai/insights.ts). Every result is turned into
 * the facts shown to the user by the server (tables, figures, links built from database ids), so the facts on screen
 * never come from the model's own text.
 */
import { z } from 'zod';
import type { ApiCtx } from '@/lib/api/context';
import { find, projectSummary, taskList, deadlines, overview, personWorkload, projectRisks, projectTimeline, recentActivity, blockingDependencies, teamWorkload, departmentWorkload, performance, managerSummary, weeklyReport, compareProjects, TASK_FILTERS, type AiScope } from '@/lib/ai/insights';
import type { Block, Entity, ToolOutput } from '@/lib/ai/types';

/* eslint-disable @typescript-eslint/no-explicit-any */
const uuid = z.string().uuid();
const projectLink = (id: string) => `/projects/${id}`;
const taskLink = (projectId: string, id: string) => `/projects/${projectId}?task=${id}`;
const STATUS: Record<string, string> = { todo: 'To Do', in_progress: 'In Progress', on_hold: 'On Hold', review: 'Ready for Review', changes_requested: 'Changes Requested', done: 'Done' };
const FILTER_TITLE: Record<string, string> = {
  overdue: 'Overdue tasks', due_today: 'Tasks due today', due_week: 'Tasks due in the next 7 days', blocked: 'Blocked or on-hold tasks',
  in_progress: 'Tasks in progress', unassigned: 'Unassigned tasks', awaiting_review: 'Tasks waiting for review',
  stale: 'Tasks not updated for 7 days', high_priority: 'High-priority open tasks', open: 'Open tasks',
};

function taskTable(tasks: any[], entities: Entity[], withProject = true): Block {
  for (const x of tasks) entities.push({ type: 'task', id: x.id, label: x.name, href: taskLink(x.project_id, x.id) });
  return {
    type: 'table',
    columns: ['Task', ...(withProject ? ['Project'] : []), 'Due', 'Priority', 'Status', 'Assigned to'],
    rows: tasks.map((x) => [
      { text: x.name, href: taskLink(x.project_id, x.id) },
      ...(withProject ? [{ text: x.project, href: projectLink(x.project_id) }] : []),
      { text: x.due_date || '-' }, { text: x.priority || '-' }, { text: STATUS[x.status] || x.status || '-' },
      { text: x.assignees?.length ? x.assignees.join(', ') : 'Unassigned' },
    ]),
  };
}

type ToolDef = {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  args: z.ZodTypeAny;
  run: (ctx: ApiCtx, scope: AiScope, args: any) => Promise<ToolOutput>;
};

export const TOOLS: ToolDef[] = [
  {
    name: 'find',
    description: 'Find projects, people and tasks by name (returns ids).',
    parameters: { type: 'object', properties: { query: { type: 'string', description: 'A project, person or task name' } }, required: ['query'] },
    args: z.object({ query: z.string().trim().min(1).max(100) }),
    run: async (ctx, scope, a) => {
      const data = await find(ctx, scope, a.query);
      const entities: Entity[] = [
        ...data.projects.map((p) => ({ type: 'project' as const, id: p.id, label: p.name, href: projectLink(p.id) })),
        ...data.people.map((p) => ({ type: 'person' as const, id: p.id, label: p.name })),
        ...data.tasks.map((x) => ({ type: 'task' as const, id: x.id, label: x.name, href: taskLink(x.project_id, x.id) })),
      ];
      return { title: `Matches for "${a.query}"`, data, facts: [], calculated: [], entities };
    },
  },
  {
    name: 'project_summary',
    description: "One project's status, progress, dates, task counts, overdue tasks, milestones, risks, team and hours.",
    parameters: { type: 'object', properties: { project_id: { type: 'string' } }, required: ['project_id'] },
    args: z.object({ project_id: uuid }),
    run: async (ctx, scope, a) => {
      const d = await projectSummary(ctx, scope, a.project_id);
      const entities: Entity[] = [{ type: 'project', id: d.project.id, label: d.project.name, href: projectLink(d.project.id) }];
      const facts: Block[] = [{
        type: 'stats', items: [
          { label: 'Status', value: String(d.project.status || '-').replace('_', ' ') },
          { label: 'Priority', value: d.project.priority || '-' },
          { label: 'Dates', value: `${d.project.start_date?.slice(0, 10) || '?'} to ${d.project.end_date?.slice(0, 10) || '?'}` },
          { label: 'Manager', value: d.project.manager || '-' },
          { label: 'Tasks', value: `${d.tasks.total} (${d.tasks.by_status.done || 0} done, ${d.tasks.overdue} overdue, ${d.tasks.unassigned_open} unassigned)` },
          { label: 'Milestones', value: `${d.milestones.done} done, ${d.milestones.pending} pending${d.milestones.overdue.length ? `, ${d.milestones.overdue.length} overdue` : ''}` },
          { label: 'Next milestone', value: d.milestones.next ? `${d.milestones.next.name} (${String(d.milestones.next.date).slice(0, 10)})` : 'None scheduled' },
          { label: 'Open risks', value: d.open_risks.length ? d.open_risks.map((r) => `${r.title} (${r.severity})`).join('; ') : 'None logged' },
          { label: 'Hours logged', value: `${d.hours.logged}h${d.hours.estimated != null ? ` of ${d.hours.estimated}h estimated` : ''}` },
          { label: 'Team', value: `${d.team_size} people` },
        ],
      }];
      if (d.overdue_tasks.length) facts.push(taskTable(d.overdue_tasks.map((x: any) => ({ ...x, project_id: d.project.id, project: d.project.name, status: '' })), entities, false));
      const calculated = [`Progress: ${d.progress_percent}% of top-level tasks done`];
      if (d.schedule_elapsed_percent != null) calculated.push(`Schedule elapsed: ${d.schedule_elapsed_percent}%`);
      if (d.days_left != null) calculated.push(d.days_left >= 0 ? `${d.days_left} days until the end date` : `${-d.days_left} days past the end date`);
      return { title: d.project.name, data: d, facts, calculated, entities };
    },
  },
  {
    name: 'tasks',
    description: 'Open tasks by filter, optionally for one project or person.',
    parameters: { type: 'object', properties: { filter: { type: 'string', enum: [...TASK_FILTERS] }, project_id: { type: 'string' }, person_id: { type: 'string' } }, required: ['filter'] },
    args: z.object({ filter: z.enum(TASK_FILTERS), project_id: uuid.optional(), person_id: uuid.optional() }),
    run: async (ctx, scope, a) => {
      const d = await taskList(ctx, scope, a);
      const entities: Entity[] = [];
      const facts: Block[] = d.tasks.length ? [taskTable(d.tasks, entities)] : [{ type: 'list', items: ['No tasks match.'] }];
      const calculated = [`${d.total} task${d.total === 1 ? '' : 's'} in total${d.total > d.tasks.length ? `, showing the first ${d.tasks.length}` : ''}`];
      return { title: FILTER_TITLE[a.filter], data: d, facts, calculated, entities };
    },
  },
  {
    name: 'deadlines',
    description: 'Task, milestone and project deadlines in the next N days (default 7).',
    parameters: { type: 'object', properties: { days: { type: 'integer', minimum: 1, maximum: 90 }, project_id: { type: 'string' } } },
    args: z.object({ days: z.number().int().min(1).max(90).optional(), project_id: uuid.optional() }),
    run: async (ctx, scope, a) => {
      const d = await deadlines(ctx, scope, a);
      const entities: Entity[] = [];
      const facts: Block[] = [];
      if (d.projects.length) {
        for (const p of d.projects) entities.push({ type: 'project', id: p.id, label: p.name, href: projectLink(p.id) });
        facts.push({ type: 'table', columns: ['Project ending', 'End date'], rows: d.projects.map((p: any) => [{ text: p.name, href: projectLink(p.id) }, { text: p.end_date.slice(0, 10) }]) });
      }
      if (d.milestones.length) facts.push({ type: 'table', columns: ['Milestone', 'Project', 'Date'], rows: d.milestones.map((m: any) => [{ text: m.name }, { text: m.project, href: projectLink(m.project_id) }, { text: String(m.date).slice(0, 10) }]) });
      if (d.tasks.length) facts.push(taskTable(d.tasks.map((x: any) => ({ ...x, status: '' })), entities));
      if (!facts.length) facts.push({ type: 'list', items: [`Nothing is due between ${d.from} and ${d.to}.`] });
      return { title: `Deadlines from ${d.from} to ${d.to}`, data: d, facts, calculated: [`${d.tasks_total} task deadline${d.tasks_total === 1 ? '' : 's'}, ${d.milestones.length} milestone${d.milestones.length === 1 ? '' : 's'}, ${d.projects.length} project end date${d.projects.length === 1 ? '' : 's'}`], entities };
    },
  },
  {
    name: 'overview',
    description: 'Project and task counts, completion rate and at-risk projects in scope.',
    parameters: { type: 'object', properties: {} },
    args: z.object({}).passthrough(),
    run: async (ctx, scope) => {
      const d = await overview(ctx, scope);
      const entities: Entity[] = d.at_risk.map((p) => ({ type: 'project' as const, id: p.id, label: p.name, href: projectLink(p.id) }));
      const facts: Block[] = [{
        type: 'stats', items: [
          { label: 'Projects', value: `${d.projects.total} (${d.projects.active} active, ${d.projects.overdue} past their end date)` },
          { label: 'Open tasks', value: `${d.tasks.open} (${d.tasks.overdue} overdue, ${d.tasks.due_this_week} due in 7 days)` },
          { label: 'Done tasks', value: `${d.tasks.done} of ${d.tasks.total}` },
        ],
      }];
      if (d.at_risk.length) facts.push({ type: 'table', columns: ['Project at risk', 'Progress', 'Why'], rows: d.at_risk.map((p) => [{ text: p.name, href: projectLink(p.id) }, { text: `${p.progress_percent}%` }, { text: p.reasons.join('; ') }]) });
      return { title: d.scope === 'organisation' ? 'Organisation overview' : 'Overview of your projects', data: d, facts, calculated: [`Task completion rate: ${d.tasks.completion_rate_percent}%`, `${d.at_risk_total} project${d.at_risk_total === 1 ? '' : 's'} at risk by the risk rules`], entities };
    },
  },
  {
    name: 'person_workload',
    description: "One person's open, overdue and review tasks, estimates, hours this week and availability.",
    parameters: { type: 'object', properties: { person_id: { type: 'string' } }, required: ['person_id'] },
    args: z.object({ person_id: uuid }),
    run: async (ctx, scope, a) => {
      const d = await personWorkload(ctx, scope, a.person_id);
      const entities: Entity[] = [{ type: 'person', id: d.person.id, label: d.person.name }];
      const facts: Block[] = [{
        type: 'stats', items: [
          { label: 'Open tasks', value: `${d.open_tasks} (${d.overdue} overdue, ${d.in_review} in review, ${d.high_priority_open} high priority)` },
          { label: 'Open work estimated', value: `${d.open_estimate_hours}h${d.tasks_without_estimate ? ` (${d.tasks_without_estimate} task${d.tasks_without_estimate === 1 ? '' : 's'} without an estimate)` : ''}` },
          { label: 'Logged this week', value: `${d.hours_logged_this_week}h of ${d.available_hours_this_week}h available${d.availability_is_default ? ' (default availability)' : ''}` },
          { label: 'Completed in 30 days', value: String(d.completed_last_30_days) },
          { label: 'Open by project', value: Object.entries(d.open_by_project).map(([k, v]) => `${k}: ${v}`).join('; ') || 'None' },
        ],
      }];
      if (d.next_due.length) facts.push(taskTable(d.next_due.map((x: any) => ({ ...x, priority: '', assignees: [d.person.name] })), entities));
      const calculated = d.available_hours_this_week > 0 ? [`Week used: ${Math.round((d.hours_logged_this_week / d.available_hours_this_week) * 100)}% of available hours`] : [];
      return { title: `Workload: ${d.person.name}`, data: d, facts, calculated, entities };
    },
  },
  {
    name: 'project_risks',
    description: 'Projects at risk with the reasons (rule-based); one project when project_id is given, else every project in scope.',
    parameters: { type: 'object', properties: { project_id: { type: 'string' } } },
    args: z.object({ project_id: uuid.optional() }),
    run: async (ctx, scope, a) => {
      const d = await projectRisks(ctx, scope, a.project_id);
      const entities: Entity[] = d.projects.map((p) => ({ type: 'project' as const, id: p.id, label: p.name, href: projectLink(p.id) }));
      const facts: Block[] = d.projects.length
        ? [{ type: 'table', columns: ['Project', 'Risk', 'Progress', 'Why'], rows: d.projects.map((p) => [{ text: p.name, href: projectLink(p.id) }, { text: p.level === 'none' ? 'No risk flags' : p.level }, { text: `${p.progress_percent}%` }, { text: p.reasons.join('; ') || 'No rule fired' }]) }]
        : [{ type: 'list', items: ['No project matches any risk rule.'] }];
      return { title: a.project_id ? `Risks: ${d.projects[0]?.name || 'project'}` : 'Projects at risk', data: d, facts, calculated: [`${d.at_risk} of ${d.checked} open project${d.checked === 1 ? '' : 's'} flagged by the risk rules`], entities };
    },
  },
  {
    name: 'project_timeline',
    description: "One project's dates, milestones (done, overdue, upcoming), next task deadlines and a projected finish from the last 14 days' pace.",
    parameters: { type: 'object', properties: { project_id: { type: 'string' } }, required: ['project_id'] },
    args: z.object({ project_id: uuid }),
    run: async (ctx, scope, a) => {
      const d = await projectTimeline(ctx, scope, a.project_id);
      const entities: Entity[] = [{ type: 'project', id: d.project.id, label: d.project.name, href: projectLink(d.project.id) }];
      const facts: Block[] = [{
        type: 'stats', items: [
          { label: 'Dates', value: `${d.project.start_date || '?'} to ${d.project.end_date || '?'}` },
          { label: 'Tasks left', value: `${d.tasks_remaining} (${d.tasks_done_last_14_days} completed in the last 14 days)` },
          { label: 'Last task due', value: d.last_task_due || 'No task due dates' },
        ],
      }];
      if (d.milestones.length) facts.push({ type: 'table', columns: ['Milestone', 'Date', 'State'], rows: d.milestones.map((m: any) => [{ text: m.name }, { text: m.date }, { text: m.state === 'done' ? `Done${m.completed_at ? ` ${m.completed_at}` : ''}` : m.state === 'overdue' ? 'Overdue' : 'Upcoming' }]) });
      if (d.next_task_deadlines.length) {
        for (const x of d.next_task_deadlines) entities.push({ type: 'task', id: x.id, label: x.name, href: taskLink(d.project.id, x.id) });
        facts.push({ type: 'table', columns: ['Next task deadlines', 'Due', 'Priority'], rows: d.next_task_deadlines.map((x: any) => [{ text: x.name, href: taskLink(d.project.id, x.id) }, { text: x.due_date }, { text: x.priority || '-' }]) });
      }
      const calculated = [`Progress: ${d.progress_percent}% of top-level tasks done`];
      if (d.schedule_elapsed_percent != null) calculated.push(`Schedule elapsed: ${d.schedule_elapsed_percent}%`);
      if (d.days_left != null) calculated.push(d.days_left >= 0 ? `${d.days_left} days until the end date` : `${-d.days_left} days past the end date`);
      calculated.push(d.projected_finish
        ? `Projected finish at the last 14 days' pace: ${d.projected_finish}${d.projected_after_end ? ' (after the end date)' : ''}`
        : 'No projected finish: no tasks were completed in the last 14 days');
      return { title: `Timeline: ${d.project.name}`, data: d, facts, calculated, entities };
    },
  },
  {
    name: 'recent_activity',
    description: 'What changed in the last N days (default 7, at most 31): task activity counts and the latest changes, optionally for one project.',
    parameters: { type: 'object', properties: { days: { type: 'integer', minimum: 1, maximum: 31 }, project_id: { type: 'string' } } },
    args: z.object({ days: z.number().int().min(1).max(31).optional(), project_id: uuid.optional() }),
    run: async (ctx, scope, a) => {
      const d = await recentActivity(ctx, scope, a);
      const entities: Entity[] = [];
      const facts: Block[] = [{ type: 'stats', items: [
        { label: 'Tasks created', value: String(d.created) }, { label: 'Tasks approved or done', value: String(d.completed) },
        { label: 'Project updates posted', value: String(d.updates) },
        { label: 'All changes', value: Object.entries(d.counts).map(([k, v]) => `${k}: ${v}`).join('; ') || 'None' },
      ] }];
      if (d.latest.length) {
        for (const r of d.latest) entities.push({ type: 'task', id: r.task_id, label: r.task, href: taskLink(r.project_id, r.task_id) });
        facts.push({ type: 'table', columns: ['When', 'Who', 'What', 'Task', 'Project'], rows: d.latest.map((r: any) => [{ text: r.when }, { text: r.who }, { text: r.change ? `${r.action} (${r.change})` : r.action }, { text: r.task, href: taskLink(r.project_id, r.task_id) }, { text: r.project, href: projectLink(r.project_id) }]) });
      }
      return { title: `What changed since ${d.since}`, data: d, facts, calculated: [], entities };
    },
  },
  {
    name: 'dependencies',
    description: 'Open tasks waiting on other unfinished tasks (late ones first), optionally for one project.',
    parameters: { type: 'object', properties: { project_id: { type: 'string' } } },
    args: z.object({ project_id: uuid.optional() }),
    run: async (ctx, scope, a) => {
      const d = await blockingDependencies(ctx, scope, a.project_id);
      const entities: Entity[] = [];
      for (const w of d.waiting) {
        entities.push({ type: 'task', id: w.task_id, label: w.task, href: taskLink(w.project_id, w.task_id) });
        entities.push({ type: 'task', id: w.waiting_on_id, label: w.waiting_on, href: taskLink(w.project_id, w.waiting_on_id) });
      }
      const facts: Block[] = d.waiting.length
        ? [{ type: 'table', columns: ['Task', 'Waiting on', 'Its status', 'Its due date', 'Project'], rows: d.waiting.map((w: any) => [{ text: w.task, href: taskLink(w.project_id, w.task_id) }, { text: w.waiting_on, href: taskLink(w.project_id, w.waiting_on_id) }, { text: STATUS[w.waiting_on_status] || w.waiting_on_status }, { text: `${w.waiting_on_due || '-'}${w.late ? ' (late)' : ''}` }, { text: w.project, href: projectLink(w.project_id) }]) }]
        : [{ type: 'list', items: ['No open task is waiting on an unfinished task.'] }];
      return { title: 'Tasks waiting on other tasks', data: d, facts, calculated: [`${d.total} waiting, ${d.waiting.filter((w: any) => w.late).length} of those shown on a late task`], entities };
    },
  },
  {
    name: 'team_workload',
    description: 'Workload per person in scope with overloaded / has-capacity states and reasons; optionally one project or department; sort by load, capacity or overdue.',
    parameters: { type: 'object', properties: { project_id: { type: 'string' }, department_id: { type: 'string' }, sort: { type: 'string', enum: ['load', 'capacity', 'overdue'] } } },
    args: z.object({ project_id: uuid.optional(), department_id: uuid.optional(), sort: z.enum(['load', 'capacity', 'overdue']).optional() }),
    run: async (ctx, scope, a) => {
      const d = await teamWorkload(ctx, scope, a);
      const entities: Entity[] = d.people.map((p: any) => ({ type: 'person' as const, id: p.id, label: p.name }));
      const facts: Block[] = d.people.length
        ? [{ type: 'table', columns: ['Person', 'State', 'Open', 'Overdue', 'Open work', 'Logged this week', 'Why'], rows: d.people.map((p: any) => [
          { text: p.name }, { text: p.state }, { text: String(p.open_tasks) }, { text: String(p.overdue) },
          { text: `${p.open_estimate_hours}h${p.without_estimate ? ` (+${p.without_estimate} unestimated)` : ''}` },
          { text: `${p.logged_this_week}h of ${p.available_this_week}h${p.availability_is_default ? '*' : ''}` },
          { text: p.reasons.join('; ') || (p.state === 'has capacity' ? 'Light load, nothing overdue' : '-') },
        ]) }]
        : [{ type: 'list', items: ['Nobody in scope matches.'] }];
      const calculated = [`${d.overloaded} overloaded, ${d.with_capacity} with capacity, of ${d.total} people`];
      if (d.people.some((p: any) => p.availability_is_default)) calculated.push('* availability not set for this week, so the default 40h is used');
      return { title: a.sort === 'capacity' ? 'Who has capacity' : a.sort === 'overdue' ? 'Overdue work by person' : 'Team workload', data: d, facts, calculated, entities };
    },
  },
  {
    name: 'department_workload',
    description: 'Workload per department (people, open and overdue tasks, overloaded people) to compare teams.',
    parameters: { type: 'object', properties: {} },
    args: z.object({}).passthrough(),
    run: async (ctx, scope) => {
      const d = await departmentWorkload(ctx, scope);
      const facts: Block[] = d.departments.length
        ? [{ type: 'table', columns: ['Department', 'People', 'Open tasks', 'Per person', 'Overdue', 'Overloaded', 'With capacity'], rows: d.departments.map((g: any) => [{ text: g.name }, { text: String(g.people) }, { text: String(g.open) }, { text: String(g.open_per_person) }, { text: String(g.overdue) }, { text: String(g.overloaded) }, { text: String(g.with_capacity) }]) }]
        : [{ type: 'list', items: ['No people in scope.'] }];
      return { title: 'Workload by department', data: d, facts, calculated: ['A person in several departments counts in each'], entities: [] };
    },
  },
  {
    name: 'performance',
    description: 'Tasks completed in the last N days (default 30) per person, on-time share and overdue now; optionally one person.',
    parameters: { type: 'object', properties: { days: { type: 'integer', minimum: 1, maximum: 365 }, person_id: { type: 'string' } } },
    args: z.object({ days: z.number().int().min(1).max(365).optional(), person_id: uuid.optional() }),
    run: async (ctx, scope, a) => {
      const d = await performance(ctx, scope, a);
      const entities: Entity[] = d.people.map((p: any) => ({ type: 'person' as const, id: p.id, label: p.name }));
      const facts: Block[] = d.people.length
        ? [{ type: 'table', columns: ['Person', 'Completed', 'On time', 'Late', 'Overdue now'], rows: d.people.map((p: any) => [{ text: p.name }, { text: String(p.completed) }, { text: p.on_time_percent == null ? '-' : `${p.on_time} (${p.on_time_percent}%)` }, { text: String(p.late) }, { text: String(p.overdue_now) }]) }]
        : [{ type: 'list', items: ['Nobody in scope.'] }];
      return { title: `Performance since ${d.since}`, data: d, facts, calculated: [`${d.total_completed} tasks completed${d.on_time_percent == null ? '' : `, ${d.on_time_percent}% on time`} (on time = done by the due date, or no due date)`], entities };
    },
  },
  {
    name: 'manager_summary',
    description: "The user's team and projects at a glance: counts, top risks, people needing attention, people with capacity, reviews waiting, last 7 days.",
    parameters: { type: 'object', properties: {} },
    args: z.object({}).passthrough(),
    run: async (ctx, scope) => {
      const d = await managerSummary(ctx, scope);
      const facts: Block[] = [{ type: 'stats', items: [
        { label: 'Projects', value: `${d.projects.active} active, ${d.projects.overdue} past their end date` },
        { label: 'Open tasks', value: `${d.tasks.open} (${d.tasks.overdue} overdue, ${d.tasks.due_this_week} due in 7 days)` },
        { label: 'Waiting for review', value: String(d.waiting_for_review) },
        { label: 'Last 7 days', value: `${d.last_7_days.created} tasks created, ${d.last_7_days.completed} approved or done` },
        { label: 'Has capacity', value: d.with_capacity.join(', ') || 'Nobody by the rules' },
      ] }];
      if (d.top_risks.length) facts.push({ type: 'table', columns: ['Top risk', 'Level', 'Why'], rows: d.top_risks.map((r: any) => [{ text: r.name }, { text: r.level }, { text: r.reasons.join('; ') }]) });
      if (d.needs_attention.length) facts.push({ type: 'table', columns: ['Needs attention', 'Why'], rows: d.needs_attention.map((p: any) => [{ text: p.name }, { text: p.reasons.join('; ') }]) });
      return { title: d.scope === 'organisation' ? 'Organisation summary' : 'Your team and projects', data: d, facts, calculated: [`Task completion rate: ${d.tasks.completion_rate_percent}%`], entities: [] };
    },
  },
  {
    name: 'weekly_report',
    description: 'The last 7 days and the next 7: tasks completed and created, overdue now, due next week, milestones, top risks; optionally one project.',
    parameters: { type: 'object', properties: { project_id: { type: 'string' } } },
    args: z.object({ project_id: uuid.optional() }),
    run: async (ctx, scope, a) => {
      const d = await weeklyReport(ctx, scope, a);
      const entities: Entity[] = [];
      const facts: Block[] = [{ type: 'stats', items: [
        { label: 'Completed in the last 7 days', value: String(d.completed_count) },
        { label: 'Created in the last 7 days', value: String(d.created_count) },
        { label: 'Overdue now', value: String(d.overdue_count) },
        { label: 'Due in the next 7 days', value: String(d.due_next_week_count) },
      ] }];
      if (d.completed.length) facts.push({ ...taskTable(d.completed.map((x: any) => ({ ...x, status: 'done' })), entities), columns: ['Completed', 'Project', 'Due', 'Priority', 'Status', 'By'] } as Block);
      if (d.due_next_week.length) facts.push({ ...taskTable(d.due_next_week, entities), columns: ['Due next week', 'Project', 'Due', 'Priority', 'Status', 'Assigned to'] } as Block);
      if (d.overdue.length) facts.push({ ...taskTable(d.overdue, entities), columns: ['Overdue', 'Project', 'Due', 'Priority', 'Status', 'Assigned to'] } as Block);
      if (d.milestones.length) facts.push({ type: 'table', columns: ['Milestone', 'Project', 'Date', 'State'], rows: d.milestones.map((m: any) => [{ text: m.name }, { text: m.project }, { text: m.date }, { text: m.state }]) });
      if (d.top_risks.length) {
        for (const p of d.top_risks) entities.push({ type: 'project', id: p.id, label: p.name, href: projectLink(p.id) });
        facts.push({ type: 'table', columns: ['Top risk', 'Level', 'Why'], rows: d.top_risks.map((p: any) => [{ text: p.name, href: projectLink(p.id) }, { text: p.level }, { text: p.reasons.join('; ') }]) });
      }
      return { title: `Weekly report${d.project ? `: ${d.project}` : ''} (${d.from} to ${d.to})`, data: d, facts, calculated: [], entities };
    },
  },
  {
    name: 'compare_projects',
    description: 'Side-by-side comparison of 2 to 4 projects: progress, schedule, overdue work, milestones, risks, hours.',
    parameters: { type: 'object', properties: { project_ids: { type: 'array', items: { type: 'string' }, minItems: 2, maxItems: 4 } }, required: ['project_ids'] },
    args: z.object({ project_ids: z.array(uuid).min(2).max(4) }),
    run: async (ctx, scope, a) => {
      const d = await compareProjects(ctx, scope, a.project_ids);
      const entities: Entity[] = d.projects.map((p: any) => ({ type: 'project' as const, id: p.id, label: p.name, href: projectLink(p.id) }));
      const metric = (label: string, f: (p: any) => string) => [{ text: label }, ...d.projects.map((p: any) => ({ text: f(p) }))];
      const facts: Block[] = [{
        type: 'table',
        columns: ['', ...d.projects.map((p: any) => p.name)],
        rows: [
          metric('Status', (p) => String(p.status || '-').replace('_', ' ')),
          metric('Progress', (p) => `${p.progress_percent}%`),
          metric('Schedule elapsed', (p) => (p.schedule_elapsed_percent == null ? '-' : `${p.schedule_elapsed_percent}%`)),
          metric('Days left', (p) => (p.days_left == null ? '-' : p.days_left >= 0 ? String(p.days_left) : `${-p.days_left} past end`)),
          metric('Tasks (overdue)', (p) => `${p.tasks_total} (${p.overdue})`),
          metric('Unassigned open tasks', (p) => String(p.unassigned_open)),
          metric('Milestones done / pending', (p) => `${p.milestones_done} / ${p.milestones_pending}${p.milestones_overdue ? ` (${p.milestones_overdue} overdue)` : ''}`),
          metric('Risk level', (p) => p.risk_level),
          metric('Open risks logged', (p) => String(p.open_risks)),
          metric('Hours logged', (p) => `${p.hours_logged}h${p.hours_estimated != null ? ` of ${p.hours_estimated}h` : ''}`),
          metric('Team', (p) => String(p.team_size)),
        ],
      }];
      return { title: `Comparison: ${d.projects.map((p: any) => p.name).join(' vs ')}`, data: d, facts, calculated: ['Progress = top-level tasks done; risk level from the risk rules'], entities };
    },
  },
];

export const TOOL_BY_NAME = new Map(TOOLS.map((t) => [t.name, t]));

/** The tool list in the provider's (OpenAI-compatible) format. */
export function toolSchemas() {
  return TOOLS.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } }));
}
