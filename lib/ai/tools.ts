/**
 * The assistant's tools: a fixed list of READ-ONLY functions. The model may only ask for these, by name, with
 * arguments checked here; each runs inside the caller's scope (lib/ai/insights.ts). Every result is turned into
 * the facts shown to the user by the server (tables, figures, links built from database ids), so the facts on screen
 * never come from the model's own text.
 */
import { z } from 'zod';
import type { ApiCtx } from '@/lib/api/context';
import { find, projectSummary, taskList, deadlines, overview, personWorkload, TASK_FILTERS, type AiScope } from '@/lib/ai/insights';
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
    description: 'Look up projects, people and tasks by name among those the user can see. Use it to turn a name into an id.',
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
    description: 'Status, progress, schedule, task counts, overdue tasks, milestones, open risks, team size and hours of one project.',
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
    description: 'Open tasks matching a filter, optionally for one project or one person: overdue, due_today, due_week, blocked, in_progress, unassigned, awaiting_review, stale (no update for 7 days), high_priority, open.',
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
    description: 'Task, milestone and project deadlines from today for the next N days (default 7, at most 90), optionally for one project.',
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
    description: 'Counts of projects and tasks in the user\'s scope (organisation-wide for super admins), the completion rate, and projects at risk with the reasons.',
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
    description: 'One person\'s workload within the user\'s projects: open, overdue and in-review tasks, estimates, hours logged this week, availability, next deadlines.',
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
];

export const TOOL_BY_NAME = new Map(TOOLS.map((t) => [t.name, t]));

/** The tool list in the provider's (OpenAI-compatible) format. */
export function toolSchemas() {
  return TOOLS.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } }));
}
