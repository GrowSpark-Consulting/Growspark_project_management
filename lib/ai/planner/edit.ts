/**
 * The manager's edits to a draft plan, checked on the server before they are saved (no AI, pure). The browser
 * sends the whole task list; the server keeps its own fields (the suggestion and the created-task id) and refuses
 * anything outside the rules: unknown people, loops, bad dates, too many tasks.
 */
import { z } from 'zod';
import { CATEGORIES, PRIORITIES, type PlanTask } from './types';
import { cleanDependencies } from './schedule';
import { MAX_TASKS } from './draft';

const KEY = /^[A-Za-z0-9_-]{1,24}$/;
const isoDay = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a date like 2026-12-31').refine((d) => !Number.isNaN(Date.parse(`${d}T00:00:00Z`)), 'Not a real date');
const line = (max: number) => z.string().trim().max(max, `At most ${max} characters`);

export const editTaskSchema = z.object({
  key: z.string().regex(KEY, 'Invalid task key'),
  module: line(120).default(''),
  title: z.string().trim().min(1, 'Every task needs a title').max(80, 'Titles can be at most 80 characters'),
  description: line(600).default(''),
  category: z.enum(CATEGORIES),
  required_skills: z.array(z.string().trim().min(1).max(40)).max(6, 'At most 6 skills per task').default([]),
  priority: z.enum(PRIORITIES),
  estimated_hours: z.number().min(0.5, 'At least half an hour').max(80, 'At most 80 hours per task: split bigger work'),
  depends_on: z.array(z.string().regex(KEY)).max(10, 'At most 10 dependencies per task').default([]),
  acceptance_criteria: z.array(z.string().trim().min(1).max(200)).max(3, 'At most 3 acceptance criteria').default([]),
  deliverable: line(200).default(''),
  assignee_ids: z.array(z.string().uuid('Invalid team member')).max(10, 'At most 10 people per task').default([]),
  start_date: isoDay.nullable().default(null),
  due_date: isoDay.nullable().default(null),
}).refine((t) => !(t.start_date && t.due_date) || t.due_date >= t.start_date, { message: 'The due date cannot be before the start date', path: ['due_date'] });

export const editPlanSchema = z.object({
  tasks: z.array(editTaskSchema).min(1, 'A plan needs at least one task').max(MAX_TASKS, `A plan can have at most ${MAX_TASKS} tasks`),
  /** The plan's updated_at the page last saw: a save from an out-of-date page is refused. */
  updated_at: z.string().min(10),
  recalculate: z.boolean().optional(),
});

export type EditTask = z.infer<typeof editTaskSchema>;

export class PlanEditError extends Error {}

/**
 * The edited tasks as plan tasks. `current`: the saved tasks (their suggestions and created ids are kept);
 * `allowed`: who may be assigned (the plan's team, still assignable by this manager); `planStart`: no task may start
 * before the plan does. References to tasks that no longer exist are dropped; loops are refused.
 */
export function applyEdits(current: PlanTask[], edited: EditTask[], allowed: Set<string>, planStart: string): PlanTask[] {
  const seen = new Set<string>();
  for (const t of edited) {
    if (seen.has(t.key)) throw new PlanEditError(`Two tasks have the same key (${t.key})`);
    seen.add(t.key);
  }
  const before = new Map(current.map((t) => [t.key, t]));
  // Tasks already created (an approval that stopped part-way) stay exactly as they are
  const gone = current.filter((t) => t.created_task_id && !seen.has(t.key));
  if (gone.length) throw new PlanEditError(`"${gone[0].title}" has already been created as a task, so it stays in the plan`);
  const latest = new Date(Date.parse(`${planStart}T00:00:00Z`) + 3 * 365 * 864e5).toISOString().slice(0, 10);
  const tasks: PlanTask[] = edited.map((t) => {
    if (before.get(t.key)?.created_task_id) return before.get(t.key)!;
    const outside = t.assignee_ids.filter((id) => !allowed.has(id));
    if (outside.length) throw new PlanEditError(`"${t.title}": ${outside.length === 1 ? 'one person is' : 'some people are'} not in this plan's team, or can no longer be assigned by you`);
    for (const d of [t.start_date, t.due_date]) {
      if (d && d < planStart) throw new PlanEditError(`"${t.title}": dates cannot be before the plan's start (${planStart})`);
      if (d && d > latest) throw new PlanEditError(`"${t.title}": that date is too far away`);
    }
    const old = before.get(t.key);
    return {
      key: t.key, module: t.module, title: t.title, description: t.description, category: t.category,
      required_skills: t.required_skills, priority: t.priority, estimated_hours: Math.round(t.estimated_hours * 2) / 2,
      depends_on: [...new Set(t.depends_on)], acceptance_criteria: t.acceptance_criteria, deliverable: t.deliverable,
      assignee_ids: [...new Set(t.assignee_ids)], start_date: t.start_date, due_date: t.due_date,
      // Kept from the server, never taken from the browser
      suggested: old?.suggested ?? { user_id: null, match: 'none', reason: 'Added by hand' },
      created_task_id: null,
      ...(old?.creating ? { creating: old.creating } : {}),
    };
  });
  const { tasks: clean, cycles } = cleanDependencies(tasks);
  if (cycles.length) throw new PlanEditError(`These dependencies go in a circle: ${cycles.map((c) => c.join(' → ')).join('; ')}. Remove one of them.`);
  return clean;
}
