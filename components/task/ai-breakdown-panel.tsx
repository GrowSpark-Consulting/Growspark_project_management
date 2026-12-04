'use client';

/**
 * AI Smart Task Breakdown, inside the task window's Subtasks tab: the AI suggests subtasks; the user edits titles,
 * descriptions, hours and priority, removes or adds subtasks and dependencies, regenerates with an optional hint,
 * then creates them under the task. Nothing is saved before "Create subtasks".
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { ApiRequestError, apiSend, errorMessage, formatDay } from '@/lib/client-api';
import { AlertTriangle, Loader2, Plus, RefreshCw, Sparkles, Trash2, X } from 'lucide-react';

/* eslint-disable @typescript-eslint/no-explicit-any */

const PRIORITIES = ['low', 'medium', 'high', 'urgent'] as const;
const PRIORITY_LABEL: Record<string, string> = { low: 'Low', medium: 'Medium', high: 'High', urgent: 'Urgent' };
const MAX = 10;

type Row = { uid: string; title: string; description: string; hours: string; priority: string; deps: string[] };
let counter = 0;
const uid = () => `r${Date.now().toString(36)}${(counter += 1)}`;

export function AiBreakdownPanel({ taskId, onCreated, onClose }: { taskId: string; onCreated: () => void; onClose: () => void }) {
  const [phase, setPhase] = useState<'loading' | 'review' | 'insufficient' | 'error' | 'creating'>('loading');
  const [rows, setRows] = useState<Row[]>([]);
  const [meta, setMeta] = useState<{ breakdown_id: string; assignees: Array<{ id: string; name: string }>; due_date: string | null } | null>(null);
  const [insufficient, setInsufficient] = useState<{ reason: string; questions: string[] } | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [hint, setHint] = useState('');
  const started = useRef(false);

  const generate = useCallback(async (withHint: string) => {
    setPhase('loading');
    setProblem(null);
    try {
      const res = await apiSend(`/api/tasks/${taskId}/ai-breakdown`, 'POST', { hint: withHint });
      const d = res.data;
      if (d.insufficient) {
        setInsufficient({ reason: d.reason, questions: d.questions || [] });
        setPhase('insufficient');
        return;
      }
      const ids = new Map<number, string>();
      const next: Row[] = d.subtasks.map((s: any) => { const id = uid(); ids.set(s.position, id); return { uid: id, title: s.title, description: s.description || '', hours: String(s.estimated_hours), priority: s.priority, deps: [] }; });
      d.subtasks.forEach((s: any, i: number) => { next[i].deps = (s.depends_on || []).map((p: number) => ids.get(p)).filter(Boolean) as string[]; });
      setRows(next);
      setMeta({ breakdown_id: d.breakdown_id, assignees: d.assignees || [], due_date: d.due_date || null });
      setPhase('review');
    } catch (e) {
      setProblem(errorMessage(e));
      setPhase('error');
    }
  }, [taskId]);

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    void generate('');
  }, [generate]);

  const update = (id: string, fields: Partial<Row>) => setRows((rs) => rs.map((r) => (r.uid === id ? { ...r, ...fields } : r)));
  const remove = (id: string) => setRows((rs) => rs.filter((r) => r.uid !== id).map((r) => ({ ...r, deps: r.deps.filter((d) => d !== id) })));
  const add = () => {
    const id = uid();
    setRows((rs) => [...rs, { uid: id, title: '', description: '', hours: '2', priority: 'medium', deps: [] }]);
    setTimeout(() => document.querySelector<HTMLInputElement>(`[data-breakdown-row="${id}"] input[name="title"]`)?.focus(), 50);
  };

  const create = async () => {
    if (!meta) return;
    const blank = rows.find((r) => !r.title.trim());
    if (blank) { toast.error('Every subtask needs a title, or remove the empty one'); return; }
    const position = new Map(rows.map((r, i) => [r.uid, i + 1]));
    const subtasks = rows.map((r) => ({
      title: r.title.trim(), description: r.description.trim(), priority: r.priority,
      estimated_hours: Math.round(Math.min(40, Math.max(0.5, Number(r.hours) || 0.5)) * 2) / 2,
      depends_on: r.deps.map((d) => position.get(d)).filter((p): p is number => !!p),
    }));
    setPhase('creating');
    try {
      const res = await apiSend(`/api/tasks/${taskId}/ai-breakdown/confirm`, 'POST', { breakdown_id: meta.breakdown_id, subtasks });
      const n = res.data?.subtasks?.length ?? subtasks.length;
      toast.success(res.data?.replay ? 'These subtasks were already created' : `${n} ${n === 1 ? 'subtask' : 'subtasks'} created`);
      onCreated();
      onClose();
    } catch (e) {
      toast.error(errorMessage(e));
      if (e instanceof ApiRequestError && e.status === 409) onCreated();
      setPhase('review');
    }
  };

  const totalHours = rows.reduce((s, r) => s + (Number(r.hours) || 0), 0);
  const busy = phase === 'loading' || phase === 'creating';

  return (
    <div className="space-y-3 rounded-lg border border-blue-200 bg-blue-50/40 p-3" aria-label="AI breakdown">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="flex items-center gap-1.5 text-sm font-semibold text-gray-900"><Sparkles className="h-4 w-4 text-blue-600" />Break down with AI</p>
        <Button type="button" size="sm" variant="ghost" onClick={onClose} disabled={phase === 'creating'} aria-label="Close the AI breakdown"><X className="h-4 w-4" /></Button>
      </div>

      {phase === 'loading' && <p className="flex items-center gap-2 py-4 text-sm text-gray-600"><Loader2 className="h-4 w-4 animate-spin" />Working out the subtasks…</p>}

      {phase === 'error' && (
        <div className="space-y-2">
          <p className="flex gap-1.5 text-sm text-red-700"><AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />{problem}</p>
          <div className="flex gap-2"><Button size="sm" onClick={() => generate(hint)}>Try again</Button><Button size="sm" variant="outline" onClick={onClose}>Cancel</Button></div>
        </div>
      )}

      {phase === 'insufficient' && insufficient && (
        <div className="space-y-2 text-sm">
          <p className="flex gap-1.5 text-amber-900"><AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />{insufficient.reason}</p>
          {insufficient.questions.length > 0 && (
            <div><p className="font-medium text-gray-800">Answer these in the task description, or as a hint below:</p>
              <ul className="ml-5 list-disc text-gray-700">{insufficient.questions.map((q) => <li key={q}>{q}</li>)}</ul></div>
          )}
        </div>
      )}

      {(phase === 'review' || phase === 'creating') && (
        <>
          <p className="text-xs text-gray-600">
            {rows.length} {rows.length === 1 ? 'subtask' : 'subtasks'}, {Math.round(totalHours * 10) / 10} h ·{' '}
            {meta?.assignees.length ? `assigned to ${meta.assignees.map((a) => a.name).join(', ')}` : 'not assigned (assign them afterwards)'}
            {meta?.due_date ? ` · due ${formatDay(meta.due_date)}, like the task` : ''}
          </p>
          <ol className="space-y-2">
            {rows.map((r, i) => (
              <li key={r.uid} data-breakdown-row={r.uid} className="space-y-2 rounded-md border bg-white p-2.5">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="w-5 text-xs font-semibold text-gray-500">{i + 1}.</span>
                  <Input name="title" aria-label={`Title of subtask ${i + 1}`} value={r.title} maxLength={120} placeholder="What to do" disabled={busy}
                    onChange={(e) => update(r.uid, { title: e.target.value })} className="min-w-0 flex-1 basis-48" />
                  <div className="w-28">
                    <Select value={r.priority} disabled={busy} onValueChange={(v) => update(r.uid, { priority: v })}>
                      <SelectTrigger aria-label={`Priority of subtask ${i + 1}`}><SelectValue /></SelectTrigger>
                      <SelectContent>{PRIORITIES.map((p) => <SelectItem key={p} value={p}>{PRIORITY_LABEL[p]}</SelectItem>)}</SelectContent>
                    </Select>
                  </div>
                  <div className="flex w-24 items-center gap-1">
                    <Input name="hours" type="number" inputMode="decimal" min={0.5} max={40} step={0.5} aria-label={`Hours of subtask ${i + 1}`} value={r.hours} disabled={busy}
                      onChange={(e) => update(r.uid, { hours: e.target.value })} />
                    <span className="text-xs text-gray-500">h</span>
                  </div>
                  <Button type="button" size="sm" variant="ghost" className="text-red-600" disabled={busy} onClick={() => remove(r.uid)} aria-label={`Remove subtask ${i + 1}`}><Trash2 className="h-3.5 w-3.5" /></Button>
                </div>
                <Textarea name="description" rows={2} maxLength={1000} aria-label={`Description of subtask ${i + 1}`} value={r.description} disabled={busy}
                  placeholder="What exactly needs doing (optional)" onChange={(e) => update(r.uid, { description: e.target.value })} />
                {r.deps.length > 0 && (
                  <div className="flex flex-wrap items-center gap-1.5 text-xs text-gray-600">
                    <span>After:</span>
                    {r.deps.map((d) => {
                      const at = rows.findIndex((x) => x.uid === d);
                      return (
                        <span key={d} className="inline-flex items-center gap-1 rounded-full bg-gray-100 px-2 py-0.5">
                          {at + 1}. {rows[at]?.title || 'subtask'}
                          <button type="button" disabled={busy} onClick={() => update(r.uid, { deps: r.deps.filter((x) => x !== d) })} aria-label={`Remove dependency on subtask ${at + 1}`} className="text-gray-500 hover:text-red-600"><X className="h-3 w-3" /></button>
                        </span>
                      );
                    })}
                  </div>
                )}
              </li>
            ))}
          </ol>
          <Button type="button" size="sm" variant="outline" onClick={add} disabled={busy || rows.length >= MAX}><Plus className="mr-1 h-4 w-4" />Add a subtask</Button>
        </>
      )}

      {phase !== 'loading' && (
        <div className="space-y-2 border-t pt-3">
          <div className="flex flex-wrap items-center gap-2">
            <Input value={hint} maxLength={500} placeholder="Hint for regenerating (optional), e.g. include the API tests" aria-label="Hint for regenerating"
              onChange={(e) => setHint(e.target.value)} disabled={busy} className="min-w-0 flex-1 basis-56 bg-white" />
            <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => generate(hint.trim())}><RefreshCw className="mr-1 h-4 w-4" />Regenerate</Button>
          </div>
          {(phase === 'review' || phase === 'creating') && (
            <div className="flex flex-wrap gap-2">
              <Button type="button" onClick={create} disabled={busy || rows.length === 0}>
                {phase === 'creating' ? <><Loader2 className="mr-1 h-4 w-4 animate-spin" />Creating…</> : `Create ${rows.length} ${rows.length === 1 ? 'subtask' : 'subtasks'}`}
              </Button>
              <Button type="button" variant="outline" onClick={onClose} disabled={phase === 'creating'}>Cancel</Button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
