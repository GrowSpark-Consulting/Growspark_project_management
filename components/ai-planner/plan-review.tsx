'use client';

/**
 * Reviewing an AI plan before anything is created: the summary against the deadline, the warnings (missing skills
 * first), each person's hours, the requirements found, and every task editable. Edits are saved automatically
 * (one save at a time; a page that is out of date is reloaded instead of overwriting newer changes).
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { apiSend, ApiRequestError, errorMessage } from '@/lib/client-api';
import { cn } from '@/lib/utils';
import { AlertTriangle, CalendarClock, CheckCircle2, Info, Loader2, Plus } from 'lucide-react';
import { TaskEditor } from './task-editor';
import type { PlanTask, PlanWarning, TeamMember } from '@/lib/ai/planner/types';

/* eslint-disable @typescript-eslint/no-explicit-any */

const EDITABLE = ['key', 'module', 'title', 'description', 'category', 'required_skills', 'priority', 'estimated_hours', 'depends_on', 'acceptance_criteria', 'deliverable', 'assignee_ids', 'start_date', 'due_date'] as const;
const toEdit = (t: PlanTask) => Object.fromEntries(EDITABLE.map((k) => [k, t[k]]));
const MAX_TASKS = 40;

function weekdays(from: string, to: string): number {
  if (!from || !to || to < from) return 0;
  const d = new Date(`${from}T00:00:00Z`); const end = new Date(`${to}T00:00:00Z`);
  let n = 0;
  while (d <= end) { if (d.getUTCDay() % 6 !== 0) n += 1; d.setUTCDate(d.getUTCDate() + 1); }
  return n;
}
const fmt = (iso: string | null | undefined) => (iso ? new Date(`${iso.slice(0, 10)}T00:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }) : '—');

export function PlanReview({ plan, onSaved, onReload, approveSlot }: {
  plan: any;
  onSaved: (plan: any) => void;
  onReload: () => Promise<void> | void;
  approveSlot?: (state: { tasks: PlanTask[]; warnings: PlanWarning[]; saving: boolean; flush: () => Promise<boolean>; updatedAt: () => string }) => ReactNode;
}) {
  const [tasks, setTasks] = useState<PlanTask[]>(plan.tasks || []);
  const [warnings, setWarnings] = useState<PlanWarning[]>(plan.warnings || []);
  const [status, setStatus] = useState<'saved' | 'pending' | 'saving' | 'error'>('saved');
  const [working, setWorking] = useState<string | null>(null);
  const tasksRef = useRef(tasks);
  const updatedAt = useRef<string>(plan.updated_at);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const chain = useRef<Promise<boolean>>(Promise.resolve(true));
  const edits = useRef(0);
  const team: TeamMember[] = useMemo(() => plan.team || [], [plan.team]);
  const dates = { start: plan.inputs?.start_date as string, deadline: plan.inputs?.deadline as string };

  const runSave = async (recalculate: boolean): Promise<boolean> => {
    const sent = edits.current;
    setStatus('saving');
    try {
      const res = await apiSend(`/api/ai/planner/plans/${plan.id}`, 'PATCH', { tasks: tasksRef.current.map(toEdit), updated_at: updatedAt.current, ...(recalculate ? { recalculate: true } : {}) });
      const next = res.data;
      updatedAt.current = next.updated_at;
      setWarnings(next.warnings || []);
      if (edits.current === sent) { tasksRef.current = next.tasks; setTasks(next.tasks); setStatus('saved'); } else setStatus('pending');
      onSaved(next);
      return true;
    } catch (e) {
      if (e instanceof ApiRequestError && e.status === 409) { toast.error(e.message); await onReload(); return false; }
      setStatus('error');
      toast.error(errorMessage(e));
      return false;
    }
  };
  /** Saves now (after any save already running). */
  const save = (recalculate = false): Promise<boolean> => {
    if (timer.current) { clearTimeout(timer.current); timer.current = null; }
    chain.current = chain.current.then(() => runSave(recalculate), () => runSave(recalculate));
    return chain.current;
  };
  const flush = async () => (timer.current || status === 'pending' || status === 'error' ? save() : chain.current);
  const update = (next: PlanTask[]) => {
    edits.current += 1;
    tasksRef.current = next;
    setTasks(next);
    setStatus('pending');
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => { void save(); }, 600);
  };

  // Unsaved edits are saved when leaving the page, and the browser warns before closing it
  useEffect(() => {
    const warn = (e: BeforeUnloadEvent) => { if (timer.current) { e.preventDefault(); e.returnValue = ''; } };
    window.addEventListener('beforeunload', warn);
    return () => { window.removeEventListener('beforeunload', warn); if (timer.current) { clearTimeout(timer.current); void runSave(false); } };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const recalculate = async () => {
    setWorking('recalculate');
    try { if (await save(true)) toast.success('Dates recalculated from the people, hours and dependencies'); } finally { setWorking(null); }
  };
  const regenerate = async (key: string, note: string) => {
    setWorking(`regen:${key}`);
    try {
      if (!(await flush())) return;
      const res = await apiSend(`/api/ai/planner/plans/${plan.id}/tasks/${encodeURIComponent(key)}/regenerate`, 'POST', { note, updated_at: updatedAt.current });
      const next = res.data;
      updatedAt.current = next.updated_at;
      edits.current += 1;
      tasksRef.current = next.tasks;
      setTasks(next.tasks);
      setWarnings(next.warnings || []);
      setStatus('saved');
      onSaved(next);
      toast.success('Task rewritten. Check its hours and dates.');
    } catch (e) {
      if (e instanceof ApiRequestError && e.status === 409) { toast.error(e.message); await onReload(); return; }
      toast.error(errorMessage(e));
    } finally {
      setWorking(null);
    }
  };
  const remove = (key: string) => update(tasks.filter((t) => t.key !== key).map((t) => ({ ...t, depends_on: t.depends_on.filter((d) => d !== key) })));
  const add = () => {
    let n = tasks.length + 1;
    while (tasks.some((t) => t.key === `n${n}`)) n += 1;
    const key = `n${n}`;
    update([...tasks, {
      key, module: 'Added by you', title: 'New task', description: '', category: 'other', required_skills: [], priority: 'medium', estimated_hours: 4,
      depends_on: [], acceptance_criteria: [], deliverable: '', assignee_ids: [], start_date: null, due_date: null,
      suggested: { user_id: null, match: 'none', reason: 'Added by hand' }, created_task_id: null,
    }]);
    setTimeout(() => document.querySelector<HTMLInputElement>(`[data-task-key="${key}"] input[name="title"]`)?.select(), 50);
  };

  // Summary
  const totalHours = tasks.reduce((s, t) => s + (Number(t.estimated_hours) || 0), 0);
  const end = tasks.map((t) => t.due_date).filter(Boolean).sort().pop() as string | undefined;
  const late = !!end && !!dates.deadline && end > dates.deadline;
  const workingDays = weekdays(dates.start, dates.deadline);
  const load = useMemo(() => {
    const hours = new Map<string, number>();
    for (const t of tasks) for (const id of t.assignee_ids) hours.set(id, (hours.get(id) || 0) + t.estimated_hours / t.assignee_ids.length);
    return team.map((m) => ({ m, hours: Math.round((hours.get(m.id) || 0) * 10) / 10, capacity: Math.round(Math.max(4, m.available_hours * 0.75) * Math.max(1, workingDays / 5)) }));
  }, [tasks, team, workingDays]);
  const modules = useMemo(() => {
    const order: string[] = [];
    const groups = new Map<string, PlanTask[]>();
    for (const t of tasks) {
      const name = t.module || 'Other';
      if (!groups.has(name)) { groups.set(name, []); order.push(name); }
      groups.get(name)!.push(t);
    }
    return order.map((name) => ({ name, tasks: groups.get(name)! }));
  }, [tasks]);
  const titleOf = (key: string) => tasks.find((t) => t.key === key)?.title || key;
  const req = plan.requirements || {};
  const busy = !!working;

  return (
    <div className="space-y-5">
      {/* Summary */}
      <div className="flex flex-wrap items-center gap-x-6 gap-y-3 rounded-lg border bg-white p-4">
        <div><div className="text-2xl font-bold tabular-nums">{tasks.length}</div><div className="text-xs text-gray-500">tasks</div></div>
        <div><div className="text-2xl font-bold tabular-nums">{Math.round(totalHours)} h</div><div className="text-xs text-gray-500">estimated</div></div>
        <div><div className="text-2xl font-bold tabular-nums">{team.length}</div><div className="text-xs text-gray-500">people</div></div>
        <div className="min-w-0">
          <div className={cn('flex items-center gap-1.5 text-sm font-medium', late ? 'text-red-700' : 'text-green-700')}>
            {late ? <AlertTriangle className="h-4 w-4" /> : <CheckCircle2 className="h-4 w-4" />}
            {end ? (late ? `Ends ${fmt(end)}, after the deadline` : `Ends ${fmt(end)}, before the deadline`) : 'No dates yet'}
          </div>
          <div className="text-xs text-gray-500">Start {fmt(dates.start)} · deadline {fmt(dates.deadline)}</div>
        </div>
        <div className="ml-auto flex flex-wrap items-center gap-2">
          <span className="text-xs text-gray-500" aria-live="polite">
            {status === 'saving' ? 'Saving…' : status === 'pending' ? 'Unsaved changes' : status === 'error' ? 'Not saved: fix the problem shown' : 'All changes saved'}
          </span>
          <Button type="button" size="sm" variant="outline" onClick={recalculate} disabled={busy}>
            {working === 'recalculate' ? <Loader2 className="mr-1 h-4 w-4 animate-spin" /> : <CalendarClock className="mr-1 h-4 w-4" />}Recalculate dates
          </Button>
          <Button type="button" size="sm" variant="outline" onClick={add} disabled={busy || tasks.length >= MAX_TASKS}><Plus className="mr-1 h-4 w-4" />Add task</Button>
        </div>
      </div>

      {/* Warnings */}
      {warnings.length > 0 && (
        <ul className="space-y-2" aria-label="Warnings">
          {warnings.map((w, i) => (
            <li key={`${w.code}-${i}`} data-warning={w.code} className={cn('flex gap-2 rounded-md border p-3 text-sm', w.level === 'warn' ? 'border-amber-300 bg-amber-50 text-amber-900' : 'border-gray-200 bg-gray-50 text-gray-700')}>
              {w.level === 'warn' ? <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" /> : <Info className="mt-0.5 h-4 w-4 shrink-0" />}
              <span className="min-w-0">
                {w.message}
                {w.task_keys?.length ? <span className="block text-xs opacity-80">Tasks: {w.task_keys.slice(0, 4).map((k) => `${k} ${titleOf(k)}`).join('; ')}{w.task_keys.length > 4 ? ` and ${w.task_keys.length - 4} more` : ''}</span> : null}
              </span>
            </li>
          ))}
        </ul>
      )}

      {/* Each person's hours */}
      <div className="rounded-lg border bg-white p-4">
        <h2 className="mb-2 text-sm font-semibold text-gray-700">Hours per person until the deadline</h2>
        <div className="flex flex-wrap gap-2">
          {load.map(({ m, hours, capacity }) => (
            <div key={m.id} className={cn('rounded-md border px-3 py-1.5 text-sm', hours > capacity ? 'border-red-300 bg-red-50' : 'border-gray-200')}>
              <span className="font-medium">{m.name}</span>{' '}
              <span className="tabular-nums text-gray-600">{hours} h / {capacity} h</span>
              {!m.skills.length && <span className="ml-1.5 rounded bg-amber-100 px-1.5 py-0.5 text-xs text-amber-800">No skills listed</span>}
            </div>
          ))}
        </div>
      </div>

      {/* Requirements found */}
      <details className="rounded-lg border bg-white p-4">
        <summary className="cursor-pointer select-none text-sm font-semibold text-gray-700">
          Requirements found in the document ({(req.modules || []).length} modules{(req.unclear || []).length ? `, ${(req.unclear || []).length} unclear points` : ''})
        </summary>
        <div className="mt-3 grid grid-cols-1 gap-4 text-sm md:grid-cols-2">
          {(req.objectives || []).length > 0 && (
            <div><h3 className="font-medium">Objectives</h3><ul className="ml-4 list-disc text-gray-700">{req.objectives.map((o: string) => <li key={o}>{o}</li>)}</ul></div>
          )}
          {(req.modules || []).map((m: any) => (
            <div key={m.name}><h3 className="font-medium">{m.name}</h3>{m.summary && <p className="text-gray-600">{m.summary}</p>}<ul className="ml-4 list-disc text-gray-700">{(m.features || []).map((f: string) => <li key={f}>{f}</li>)}</ul></div>
          ))}
          {(req.unclear || []).length > 0 && (
            <div className="rounded-md bg-amber-50 p-3 md:col-span-2"><h3 className="font-medium text-amber-900">Unclear in the document: check before approving</h3><ul className="ml-4 list-disc text-amber-900">{req.unclear.map((u: string) => <li key={u}>{u}</li>)}</ul></div>
          )}
        </div>
      </details>

      {/* Tasks by module */}
      {modules.map((group) => (
        <section key={group.name} className="space-y-2">
          <h2 className="text-base font-semibold text-gray-900">
            {group.name} <span className="text-sm font-normal text-gray-500">· {group.tasks.length} {group.tasks.length === 1 ? 'task' : 'tasks'}, {Math.round(group.tasks.reduce((s, t) => s + t.estimated_hours, 0))} h</span>
          </h2>
          {group.tasks.map((t) => (
            <TaskEditor key={t.key} task={t} tasks={tasks} team={team} busy={busy || !!t.created_task_id}
              onChange={(next) => update(tasks.map((x) => (x.key === t.key ? next : x)))}
              onDelete={() => { if (t.created_task_id) toast.error('This task has already been created'); else if (tasks.length > 1) remove(t.key); else toast.error('A plan needs at least one task'); }}
              onRegenerate={(note) => regenerate(t.key, note)} />
          ))}
        </section>
      ))}

      {approveSlot?.({ tasks, warnings, saving: status === 'saving' || status === 'pending', flush, updatedAt: () => updatedAt.current })}
    </div>
  );
}
