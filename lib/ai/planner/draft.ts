/**
 * Turning the AI's task draft into the plan the manager reviews (no AI, pure): dependencies cleaned, a person
 * suggested for each task, dates set, and warnings written in plain words. rescheduleTasks redoes the dates (and the
 * warnings) after the manager changes people, hours or dependencies.
 */
import type { DraftTask, PlanTask, PlanWarning, TeamMember } from './types';
import { suggestPeople, weeklyCapacity } from './match';
import { cleanDependencies, schedule, workOrder, workingDaysBetween } from './schedule';

export const MAX_TASKS = 40;

export interface PlanDates { start_date: string; deadline: string }

const nameOf = (team: TeamMember[], id: string) => team.find((m) => m.id === id)?.name || 'A team member';
const list = (names: string[]) => (names.length <= 2 ? names.join(' and ') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`);
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** The first plan from the AI's draft. `proposed`: how many tasks the AI proposed before the cap. */
export function buildPlan(draft: DraftTask[], team: TeamMember[], dates: PlanDates, opts: { proposed?: number; unclear?: string[] } = {}): { tasks: PlanTask[]; warnings: PlanWarning[] } {
  const { tasks: clean, unknown, cycles } = cleanDependencies(draft.slice(0, MAX_TASKS));
  const ordered = workOrder(clean);
  const { byTask } = suggestPeople(ordered, team);
  const tasks: PlanTask[] = clean.map((t) => {
    const s = byTask.get(t.key) || { user_id: null, match: 'none' as const, reason: '' };
    return { ...t, assignee_ids: s.user_id ? [s.user_id] : [], suggested: s, start_date: null, due_date: null, created_task_id: null };
  });
  const result = rescheduleTasks(tasks, team, dates, opts.unclear);
  const extra: PlanWarning[] = [];
  if (cycles.length) {
    extra.push({ code: 'cycles_removed', level: 'warn', message: `${plural(cycles.length, 'circular dependency was', 'circular dependencies were')} removed: ${cycles.map((c) => c.join(' → ')).join('; ')}. Check the order of these tasks.`, task_keys: [...new Set(cycles.flat())] });
  }
  if (unknown.length) {
    extra.push({ code: 'unknown_dependencies', level: 'info', message: `${plural(unknown.length, 'dependency on a task that does not exist was', 'dependencies on tasks that do not exist were')} removed.` });
  }
  if ((opts.proposed || 0) > MAX_TASKS) {
    extra.push({ code: 'tasks_capped', level: 'warn', message: `The AI proposed ${opts.proposed} tasks; the first ${MAX_TASKS} are kept. Add any missing work by hand.` });
  }
  return { tasks: result.tasks, warnings: [...extra, ...result.warnings] };
}

/** New dates and warnings for the tasks as they are now (people, hours and dependencies kept). */
export function rescheduleTasks(input: PlanTask[], team: TeamMember[], dates: PlanDates, unclear: string[] = []): { tasks: PlanTask[]; warnings: PlanWarning[] } {
  const { tasks: clean } = cleanDependencies(input);
  const plan = schedule(clean, team, dates.start_date, dates.deadline);
  const tasks = clean.map((t) => ({ ...t, start_date: plan.dates.get(t.key)?.start_date ?? null, due_date: plan.dates.get(t.key)?.due_date ?? null }));
  return { tasks, warnings: assessPlan(tasks, team, dates, unclear) };
}

const nextDay = (iso: string) => {
  const d = new Date(`${iso.slice(0, 10)}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
};

/**
 * Warnings for the plan as it stands, from the tasks' own dates (so they stay true after the manager edits dates by
 * hand): missing skills, suggestions by workload only, nobody assigned, missing dates, tasks that start before what
 * they depend on has finished, the deadline, overloaded people and unclear requirements.
 */
export function assessPlan(tasks: PlanTask[], team: TeamMember[], dates: PlanDates, unclear: string[] = []): PlanWarning[] {
  const warnings: PlanWarning[] = [];
  const noSkills = team.filter((m) => !m.skills.length);
  if (noSkills.length) {
    warnings.push({
      code: 'skills_missing', level: 'warn', user_ids: noSkills.map((m) => m.id),
      message: `${list(noSkills.map((m) => m.name))} ${noSkills.length === 1 ? 'has' : 'have'} no skills listed in their profile, so suggestions for them use role and workload only. Ask them to add their skills on their Profile page.`,
    });
  }
  const byWorkload = tasks.filter((t) => t.suggested.match === 'workload' && t.assignee_ids.length === 1 && t.assignee_ids[0] === t.suggested.user_id);
  if (byWorkload.length) {
    warnings.push({ code: 'no_skill_match', level: 'warn', task_keys: byWorkload.map((t) => t.key), message: `${plural(byWorkload.length, 'task has', 'tasks have')} no team member with a matching skill or role; the suggestion is by workload only. Check these assignments.` });
  }
  const unassigned = tasks.filter((t) => !t.assignee_ids.length);
  if (unassigned.length) {
    warnings.push({ code: 'unassigned', level: 'warn', task_keys: unassigned.map((t) => t.key), message: `${plural(unassigned.length, 'task has', 'tasks have')} nobody assigned.` });
  }
  const undated = tasks.filter((t) => !t.start_date || !t.due_date);
  if (undated.length) {
    warnings.push({ code: 'undated', level: 'warn', task_keys: undated.map((t) => t.key), message: `${plural(undated.length, 'task has', 'tasks have')} no dates yet. Use Recalculate dates, or set them by hand.` });
  }
  const byKey = new Map(tasks.map((t) => [t.key, t]));
  const early = tasks.filter((t) => t.start_date && t.depends_on.some((d) => { const due = byKey.get(d)?.due_date; return !!due && t.start_date! <= due; }));
  if (early.length) {
    warnings.push({ code: 'dependency_dates', level: 'warn', task_keys: early.map((t) => t.key), message: `${plural(early.length, 'task starts', 'tasks start')} before a task ${early.length === 1 ? 'it depends' : 'they depend'} on has finished. Use Recalculate dates, or adjust the dates.` });
  }

  // Hours per person (shared tasks split evenly) and the plan's end against the deadline
  const hours = new Map<string, number>();
  for (const t of tasks) for (const id of t.assignee_ids) hours.set(id, (hours.get(id) || 0) + t.estimated_hours / t.assignee_ids.length);
  const end = tasks.map((t) => t.due_date).filter((d): d is string => !!d).sort().pop() || null;
  const workingDays = workingDaysBetween(dates.start_date, dates.deadline);
  if (end && end > dates.deadline) {
    const overrun = workingDaysBetween(nextDay(dates.deadline), end);
    const busiest = [...hours].sort((a, b) => b[1] - a[1])[0];
    warnings.push({
      code: 'deadline_overrun', level: 'warn', user_ids: busiest ? [busiest[0]] : undefined,
      message: `The plan needs until ${end}, ${plural(overrun, 'working day', 'working days')} after the deadline (${dates.deadline}).${busiest ? ` The busiest person is ${nameOf(team, busiest[0])} with ${Math.round(busiest[1])} h.` : ''} Consider adding people, moving the deadline or removing tasks. Dates were not squeezed to fit.`,
    });
  } else if (end && workingDays > 0) {
    const slack = end < dates.deadline ? workingDaysBetween(nextDay(end), dates.deadline) : 0;
    if (slack < Math.max(1, Math.round(workingDays * 0.1))) {
      warnings.push({ code: 'tight_schedule', level: 'info', message: `The plan ends on ${end}, ${plural(slack, 'working day', 'working days')} before the deadline: there is little room for delays.` });
    }
    const overPlanned = team.filter((m) => (hours.get(m.id) || 0) > weeklyCapacity(m) * Math.max(1, workingDays / 5) * 1.0001);
    if (overPlanned.length) {
      warnings.push({ code: 'overloaded', level: 'info', user_ids: overPlanned.map((m) => m.id), message: `${list(overPlanned.map((m) => m.name))} ${overPlanned.length === 1 ? 'is' : 'are'} given more hours than they have before the deadline.` });
    }
  }
  const overloaded = team.filter((m) => m.open_hours > m.available_hours);
  if (overloaded.length) {
    warnings.push({ code: 'overloaded', level: 'info', user_ids: overloaded.map((m) => m.id), message: `${list(overloaded.map((m) => `${m.name} (${Math.round(m.open_hours)} h open)`))} already ${overloaded.length === 1 ? 'has' : 'have'} more open work than a week's hours; dates for their tasks may slip.` });
  }
  if (unclear.length) {
    warnings.push({ code: 'unclear_requirements', level: 'info', message: `The document leaves ${plural(unclear.length, 'point', 'points')} unclear. Check them before approving.` });
  }
  return warnings;
}

/** Warnings about the AI's draft itself (kept when the manager edits the plan). */
export const DRAFT_WARNING_CODES = ['cycles_removed', 'unknown_dependencies', 'tasks_capped'] as const;
