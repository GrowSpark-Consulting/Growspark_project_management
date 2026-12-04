'use client';

/**
 * One task of an AI plan, fully editable: title, description, people, priority, hours, dates, category, skills,
 * dependencies, acceptance criteria and deliverable. Text fields save when you leave them; choices save at once.
 * Regenerate asks the AI to rewrite this task (with an optional note); Delete removes it.
 */
import { useEffect, useState } from 'react';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { Button } from '@/components/ui/button';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { cn } from '@/lib/utils';
import { AlertTriangle, Loader2, RefreshCw, Trash2 } from 'lucide-react';
import { CATEGORIES, PRIORITIES, type PlanTask, type TeamMember } from '@/lib/ai/planner/types';

const CATEGORY_LABEL: Record<string, string> = {
  frontend: 'Frontend', backend: 'Backend', database: 'Database', api_integration: 'API / integration', testing: 'Testing',
  design: 'Design', devops: 'DevOps', documentation: 'Documentation', project_management: 'Project management', other: 'Other',
};
const PRIORITY_LABEL: Record<string, string> = { low: 'Low', medium: 'Medium', high: 'High', urgent: 'Urgent' };

/** A text value edited locally and handed back when the field is left. */
function useDraft<T>(value: T): [T, (v: T) => void] {
  const [draft, setDraft] = useState(value);
  useEffect(() => setDraft(value), [value]);
  return [draft, setDraft];
}

const label = 'block text-xs font-medium text-gray-500 mb-1';

export function TaskEditor({ task, tasks, team, busy, onChange, onDelete, onRegenerate }: {
  task: PlanTask;
  tasks: PlanTask[];
  team: TeamMember[];
  busy: boolean;
  onChange: (task: PlanTask) => void;
  onDelete: () => void;
  onRegenerate: (note: string) => Promise<void>;
}) {
  const [title, setTitle] = useDraft(task.title);
  const [description, setDescription] = useDraft(task.description);
  const [hours, setHours] = useDraft(String(task.estimated_hours));
  const [skills, setSkills] = useDraft(task.required_skills.join(', '));
  const [criteria, setCriteria] = useDraft(task.acceptance_criteria.join('\n'));
  const [deliverable, setDeliverable] = useDraft(task.deliverable);
  const [regenOpen, setRegenOpen] = useState(false);
  const [note, setNote] = useState('');
  const [regenerating, setRegenerating] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);

  const set = (fields: Partial<PlanTask>) => onChange({ ...task, ...fields });
  const nameOf = (id: string | null) => team.find((m) => m.id === id)?.name || 'Nobody';
  const byKey = new Map(tasks.map((t) => [t.key, t]));
  const early = task.start_date ? task.depends_on.filter((d) => { const due = byKey.get(d)?.due_date; return !!due && task.start_date! <= due; }) : [];
  const others = tasks.filter((t) => t.key !== task.key);

  const regenerate = async () => {
    setRegenerating(true);
    try {
      await onRegenerate(note.trim());
      setRegenOpen(false);
      setNote('');
    } finally {
      setRegenerating(false);
    }
  };

  return (
    <div data-task-key={task.key} className="rounded-lg border bg-white p-3 sm:p-4 space-y-3">
      <div className="flex flex-wrap items-start gap-2">
        <span className="mt-2 rounded bg-gray-100 px-1.5 py-0.5 text-xs font-mono text-gray-600">{task.key}</span>
        {task.created_task_id && <span className="mt-2 rounded bg-green-100 px-1.5 py-0.5 text-xs font-medium text-green-800">Created</span>}
        <div className="min-w-0 flex-1 basis-60">
          <Input name="title" aria-label={`Title of ${task.key}`} value={title} maxLength={80} disabled={busy}
            onChange={(e) => setTitle(e.target.value)}
            onBlur={() => { const v = title.trim(); if (!v) { setTitle(task.title); return; } if (v !== task.title) set({ title: v }); }}
            className="font-medium" />
        </div>
        <div className="w-32">
          <Select value={task.priority} disabled={busy} onValueChange={(v) => set({ priority: v as PlanTask['priority'] })}>
            <SelectTrigger aria-label={`Priority of ${task.key}`}><SelectValue /></SelectTrigger>
            <SelectContent>{PRIORITIES.map((p) => <SelectItem key={p} value={p}>{PRIORITY_LABEL[p]}</SelectItem>)}</SelectContent>
          </Select>
        </div>
        <div className="flex w-28 items-center gap-1">
          <Input name="hours" type="number" inputMode="decimal" min={0.5} max={80} step={0.5} aria-label={`Hours of ${task.key}`} value={hours} disabled={busy}
            onChange={(e) => setHours(e.target.value)}
            onBlur={() => {
              const n = Math.round(Math.min(80, Math.max(0.5, Number(hours))) * 2) / 2;
              if (!Number.isFinite(Number(hours)) || !hours.trim()) { setHours(String(task.estimated_hours)); return; }
              setHours(String(n));
              if (n !== task.estimated_hours) set({ estimated_hours: n });
            }} />
          <span className="text-sm text-gray-500">h</span>
        </div>
        <div className="flex gap-1">
          <Button type="button" size="sm" variant="outline" disabled={busy || regenerating} onClick={() => setRegenOpen((o) => !o)} aria-label={`Regenerate ${task.key}`}>
            <RefreshCw className="h-3.5 w-3.5 sm:mr-1" /><span className="hidden sm:inline">Regenerate</span>
          </Button>
          {confirmDelete ? (
            <>
              <Button type="button" size="sm" variant="destructive" disabled={busy} onClick={onDelete}>Delete</Button>
              <Button type="button" size="sm" variant="ghost" onClick={() => setConfirmDelete(false)}>Keep</Button>
            </>
          ) : (
            <Button type="button" size="sm" variant="ghost" className="text-red-600" disabled={busy} onClick={() => setConfirmDelete(true)} aria-label={`Delete ${task.key}`}>
              <Trash2 className="h-3.5 w-3.5" />
            </Button>
          )}
        </div>
      </div>

      {regenOpen && (
        <div className="flex flex-wrap items-center gap-2 rounded-md bg-blue-50 p-2">
          <Input value={note} maxLength={500} placeholder="What should change? (optional, e.g. split out the tests)" className="min-w-0 flex-1 basis-60 bg-white"
            aria-label={`Note for regenerating ${task.key}`} onChange={(e) => setNote(e.target.value)} disabled={regenerating} />
          <Button type="button" size="sm" onClick={regenerate} disabled={regenerating}>
            {regenerating ? <><Loader2 className="h-3.5 w-3.5 mr-1 animate-spin" />Rewriting…</> : 'Rewrite this task'}
          </Button>
          <Button type="button" size="sm" variant="ghost" onClick={() => setRegenOpen(false)} disabled={regenerating}>Cancel</Button>
        </div>
      )}

      <div>
        <label className={label} htmlFor={`desc-${task.key}`}>Description</label>
        <Textarea id={`desc-${task.key}`} name="description" rows={2} maxLength={600} value={description} disabled={busy}
          onChange={(e) => setDescription(e.target.value)}
          onBlur={() => { const v = description.trim(); if (v !== task.description) set({ description: v }); }} />
      </div>

      <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
        <div className="min-w-0">
          <span className={label}>People</span>
          <div className="flex flex-wrap gap-1.5" role="group" aria-label={`People on ${task.key}`}>
            {team.map((m) => {
              const on = task.assignee_ids.includes(m.id);
              return (
                <button key={m.id} type="button" aria-pressed={on} disabled={busy}
                  onClick={() => set({ assignee_ids: on ? task.assignee_ids.filter((id) => id !== m.id) : [...task.assignee_ids, m.id].slice(0, 10) })}
                  className={cn('rounded-full border px-2.5 py-1 text-xs transition-colors', on ? 'border-blue-600 bg-blue-600 text-white' : 'border-gray-300 bg-white text-gray-700 hover:border-gray-400')}>
                  {m.name}
                </button>
              );
            })}
          </div>
          {task.suggested.user_id && (
            <p className={cn('mt-1.5 text-xs', task.suggested.match === 'workload' ? 'text-amber-700' : 'text-gray-500')}>
              {task.suggested.match === 'workload' && <AlertTriangle className="mr-1 inline h-3 w-3" />}
              Suggested: {nameOf(task.suggested.user_id)} · {task.suggested.reason}
            </p>
          )}
        </div>
        <div className="grid min-w-0 grid-cols-2 gap-2">
          <div className="min-w-0">
            <label className={label} htmlFor={`start-${task.key}`}>Start</label>
            <Input id={`start-${task.key}`} name="start_date" type="date" value={task.start_date || ''} disabled={busy}
              onChange={(e) => set({ start_date: e.target.value || null })} />
          </div>
          <div className="min-w-0">
            <label className={label} htmlFor={`due-${task.key}`}>Due</label>
            <Input id={`due-${task.key}`} name="due_date" type="date" value={task.due_date || ''} min={task.start_date || undefined} disabled={busy}
              onChange={(e) => set({ due_date: e.target.value || null })} />
          </div>
          {early.length > 0 && (
            <p className="col-span-2 text-xs text-red-600">Starts before {early.map((d) => `“${byKey.get(d)?.title}”`).join(', ')} is due.</p>
          )}
        </div>
        <div className="min-w-0">
          <span className={label}>Category</span>
          <Select value={task.category} disabled={busy} onValueChange={(v) => set({ category: v as PlanTask['category'] })}>
            <SelectTrigger aria-label={`Category of ${task.key}`}><SelectValue /></SelectTrigger>
            <SelectContent>{CATEGORIES.map((c) => <SelectItem key={c} value={c}>{CATEGORY_LABEL[c]}</SelectItem>)}</SelectContent>
          </Select>
        </div>
      </div>

      <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
        <div className="min-w-0">
          <label className={label} htmlFor={`skills-${task.key}`}>Skills needed</label>
          <Input id={`skills-${task.key}`} name="skills" value={skills} placeholder="e.g. React, PostgreSQL" disabled={busy}
            onChange={(e) => setSkills(e.target.value)}
            onBlur={() => {
              const list = skills.split(',').map((s) => s.trim().slice(0, 40)).filter(Boolean).slice(0, 6);
              setSkills(list.join(', '));
              if (list.join('|') !== task.required_skills.join('|')) set({ required_skills: list });
            }} />
        </div>
        <details className="min-w-0 rounded-md border px-3 py-2 text-sm">
          <summary className="cursor-pointer select-none text-gray-700">Depends on{task.depends_on.length ? ` (${task.depends_on.length})` : ''}</summary>
          <div className="mt-2 max-h-48 space-y-1 overflow-y-auto">
            {others.length === 0 && <p className="text-xs text-gray-500">No other tasks.</p>}
            {others.map((o) => {
              const on = task.depends_on.includes(o.key);
              return (
                <label key={o.key} className="flex items-start gap-2 text-xs">
                  <input type="checkbox" className="mt-0.5" checked={on} disabled={busy || (!on && task.depends_on.length >= 10)}
                    onChange={() => set({ depends_on: on ? task.depends_on.filter((d) => d !== o.key) : [...task.depends_on, o.key] })} />
                  <span className="min-w-0"><span className="font-mono text-gray-500">{o.key}</span> {o.title}</span>
                </label>
              );
            })}
          </div>
        </details>
        <div className="min-w-0">
          <label className={label} htmlFor={`deliverable-${task.key}`}>Deliverable</label>
          <Input id={`deliverable-${task.key}`} name="deliverable" value={deliverable} maxLength={200} disabled={busy}
            onChange={(e) => setDeliverable(e.target.value)}
            onBlur={() => { const v = deliverable.trim(); if (v !== task.deliverable) set({ deliverable: v }); }} />
        </div>
      </div>

      <div>
        <label className={label} htmlFor={`criteria-${task.key}`}>Acceptance criteria (one per line, up to 3)</label>
        <Textarea id={`criteria-${task.key}`} name="acceptance_criteria" rows={2} value={criteria} disabled={busy}
          onChange={(e) => setCriteria(e.target.value)}
          onBlur={() => {
            const list = criteria.split('\n').map((s) => s.trim().slice(0, 200)).filter(Boolean).slice(0, 3);
            setCriteria(list.join('\n'));
            if (list.join('|') !== task.acceptance_criteria.join('|')) set({ acceptance_criteria: list });
          }} />
      </div>
    </div>
  );
}
