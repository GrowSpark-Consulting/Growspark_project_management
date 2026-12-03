/**
 * Dates for the plan (no AI, pure). Working days are Monday to Friday. Each person can give 75% of their available
 * hours (a week's hours / 5 per day) to the plan. Tasks are placed in dependency order (urgent and high priority
 * first among those ready): a task starts when everything it depends on has finished and its people are free, and
 * lasts as many working days as its hours need. Dates are never squeezed to fit the deadline: when the plan runs
 * past it, the overrun is reported instead.
 */
import type { TeamMember } from './types';
import { weeklyCapacity } from './match';

const RANK: Record<string, number> = { urgent: 0, high: 1, medium: 2, low: 3 };
const DEFAULT_DAILY = 6;

type Deps = { key: string; depends_on: string[] };

/** Removes dependencies on missing tasks or on the task itself, and breaks loops (reported). Returns copies. */
export function cleanDependencies<T extends Deps>(tasks: T[]): { tasks: T[]; unknown: string[]; cycles: string[][] } {
  const keys = new Set(tasks.map((t) => t.key));
  const unknown: string[] = [];
  const cleaned = tasks.map((t) => ({
    ...t,
    depends_on: [...new Set(t.depends_on)].filter((d) => {
      if (d === t.key) return false;
      if (!keys.has(d)) { unknown.push(`${t.key} -> ${d}`); return false; }
      return true;
    }),
  }));
  const byKey = new Map(cleaned.map((t) => [t.key, t]));
  const state = new Map<string, 1 | 2>();
  const cycles: string[][] = [];
  const visit = (key: string, path: string[]) => {
    state.set(key, 1);
    const task = byKey.get(key)!;
    for (const dep of [...task.depends_on]) {
      const s = state.get(dep);
      if (s === 1) {
        // dep is being visited above us: this edge closes a loop, so it is removed
        task.depends_on = task.depends_on.filter((d) => d !== dep);
        const chain = [...path, key];
        cycles.push([...chain.slice(chain.indexOf(dep)), dep]);
      } else if (!s) {
        visit(dep, [...path, key]);
      }
    }
    state.set(key, 2);
  };
  for (const t of cleaned) if (!state.get(t.key)) visit(t.key, []);
  return { tasks: cleaned, unknown, cycles };
}

/** Dependency order (no loops assumed); among tasks ready at the same time, higher priority first, then as listed. */
export function workOrder<T extends Deps & { priority?: string }>(tasks: T[]): T[] {
  const index = new Map(tasks.map((t, i) => [t.key, i]));
  const waiting = new Map(tasks.map((t) => [t.key, new Set(t.depends_on.filter((d) => index.has(d)))]));
  const out: T[] = [];
  const done = new Set<string>();
  while (out.length < tasks.length) {
    const ready = tasks.filter((t) => !done.has(t.key) && [...waiting.get(t.key)!].every((d) => done.has(d)));
    if (!ready.length) { // a loop slipped through: keep the rest in their listed order
      for (const t of tasks) if (!done.has(t.key)) { out.push(t); done.add(t.key); }
      break;
    }
    ready.sort((a, b) => (RANK[a.priority || 'medium'] ?? 2) - (RANK[b.priority || 'medium'] ?? 2) || index.get(a.key)! - index.get(b.key)!);
    out.push(ready[0]);
    done.add(ready[0].key);
  }
  return out;
}

const day = (iso: string) => new Date(`${iso.slice(0, 10)}T00:00:00Z`);
const iso = (d: Date) => d.toISOString().slice(0, 10);
const weekend = (d: Date) => d.getUTCDay() === 0 || d.getUTCDay() === 6;

/** The first working day on or after the date. */
export function firstWorkingDay(date: string): string {
  const d = day(date);
  while (weekend(d)) d.setUTCDate(d.getUTCDate() + 1);
  return iso(d);
}

/** The date `n` working days after `start` (start itself = 0; start is moved to a working day first). */
export function addWorkingDays(start: string, n: number): string {
  const d = day(firstWorkingDay(start));
  let left = n;
  while (left > 0) {
    d.setUTCDate(d.getUTCDate() + 1);
    if (!weekend(d)) left -= 1;
  }
  return iso(d);
}

/** Working days from `start` to `end`, both included (0 when end is before start). */
export function workingDaysBetween(start: string, end: string): number {
  const d = day(firstWorkingDay(start));
  const last = day(end);
  let n = 0;
  while (d <= last) { if (!weekend(d)) n += 1; d.setUTCDate(d.getUTCDate() + 1); }
  return n;
}

export interface ScheduleTask extends Deps { estimated_hours: number; assignee_ids: string[]; priority?: string }
export interface ScheduleResult {
  dates: Map<string, { start_date: string; due_date: string }>;
  end: string | null;
  /** Working days the plan runs past the deadline (0 when it fits). */
  overrunDays: number;
  /** Working days from the start to the deadline. */
  workingDays: number;
  /** Working days left between the plan's end and the deadline. */
  slackDays: number;
  /** Hours planned per person. */
  hours: Map<string, number>;
}

export function schedule(tasks: ScheduleTask[], team: TeamMember[], startDate: string, deadline: string): ScheduleResult {
  const start = firstWorkingDay(startDate);
  const dailyOf = new Map(team.map((m) => [m.id, weeklyCapacity(m) / 5]));
  const free = new Map<string, number>();
  const ends = new Map<string, number>();
  const dates = new Map<string, { start_date: string; due_date: string }>();
  const hours = new Map<string, number>();
  let lastDay = -1;
  for (const task of workOrder(tasks)) {
    const people = task.assignee_ids.length ? task.assignee_ids : [`unassigned:${task.key}`];
    const daily = people.reduce((s, p) => s + (dailyOf.get(p) ?? DEFAULT_DAILY), 0) || DEFAULT_DAILY;
    const depsDone = Math.max(0, ...task.depends_on.map((d) => Math.ceil(ends.get(d) ?? 0)));
    const begin = Math.max(depsDone, ...people.map((p) => free.get(p) ?? 0));
    const end = begin + Math.max(task.estimated_hours, 0.5) / daily;
    for (const p of people) free.set(p, end);
    for (const p of task.assignee_ids) hours.set(p, (hours.get(p) || 0) + task.estimated_hours / task.assignee_ids.length);
    ends.set(task.key, end);
    const first = Math.floor(begin);
    const due = Math.max(first, Math.ceil(end) - 1);
    lastDay = Math.max(lastDay, due);
    dates.set(task.key, { start_date: addWorkingDays(start, first), due_date: addWorkingDays(start, due) });
  }
  const workingDays = workingDaysBetween(start, deadline);
  const deadlineIndex = workingDays - 1;
  return {
    dates,
    end: lastDay >= 0 ? addWorkingDays(start, lastDay) : null,
    overrunDays: Math.max(0, lastDay - deadlineIndex),
    workingDays,
    slackDays: Math.max(0, deadlineIndex - lastDay),
    hours,
  };
}
