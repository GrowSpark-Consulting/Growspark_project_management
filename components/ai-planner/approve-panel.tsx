'use client';

/**
 * The last step: Approve & create. Shows what will be created and for whom, refuses while dates are missing or a task
 * starts before what it depends on, then creates the tasks (in several requests for long plans) with progress.
 * Nothing is created before the manager confirms.
 */
import { useState } from 'react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { apiSend, errorMessage } from '@/lib/client-api';
import { AlertTriangle, CheckCircle2, Loader2 } from 'lucide-react';
import type { PlanTask, PlanWarning, TeamMember } from '@/lib/ai/planner/types';

/* eslint-disable @typescript-eslint/no-explicit-any */

const BLOCKING = ['undated', 'dependency_dates'];

/** Calls approve until every task exists; reports progress. Returns the final plan. */
export async function runApproval(planId: string, updatedAt: string | undefined, onProgress: (c: { created: number; total: number }) => void): Promise<any> {
  let res = await apiSend(`/api/ai/planner/plans/${planId}/approve`, 'POST', updatedAt ? { updated_at: updatedAt } : {});
  for (let i = 0; res.data.status === 'creating' && i < 100; i++) {
    onProgress(res.data.creation);
    res = await apiSend(`/api/ai/planner/plans/${planId}/approve`, 'POST', {});
  }
  return res.data;
}

export function ApprovePanel({ plan, tasks, warnings, saving, flush, updatedAt, onDone }: {
  plan: any;
  tasks: PlanTask[];
  warnings: PlanWarning[];
  saving: boolean;
  flush: () => Promise<boolean>;
  updatedAt: () => string;
  onDone: (plan: any | null) => void;
}) {
  const [confirming, setConfirming] = useState(false);
  const [progress, setProgress] = useState<{ created: number; total: number } | null>(null);
  const remaining = tasks.filter((t) => !t.created_task_id);
  const blocking = warnings.filter((w) => BLOCKING.includes(w.code));
  const team: TeamMember[] = plan.team || [];
  const people = team.map((m) => {
    const mine = remaining.filter((t) => t.assignee_ids.includes(m.id));
    return { m, count: mine.length, hours: Math.round(mine.reduce((s, t) => s + t.estimated_hours / t.assignee_ids.length, 0)) };
  }).filter((p) => p.count > 0);
  const nobody = remaining.filter((t) => !t.assignee_ids.length).length;

  const approve = async () => {
    setConfirming(false);
    if (!(await flush())) return;
    setProgress({ created: tasks.length - remaining.length, total: tasks.length });
    try {
      const done = await runApproval(plan.id, updatedAt(), setProgress);
      toast.success(`${done.creation?.total ?? tasks.length} tasks created`);
      onDone(done);
    } catch (e) {
      toast.error(errorMessage(e));
      onDone(null);
    } finally {
      setProgress(null);
    }
  };

  return (
    <div className="space-y-3 rounded-lg border-2 border-blue-200 bg-white p-4">
      <div className="flex flex-wrap items-center gap-3">
        <Button onClick={() => setConfirming(true)} disabled={saving || !!progress || blocking.length > 0 || remaining.length === 0}>
          {progress ? <><Loader2 className="mr-1 h-4 w-4 animate-spin" />Creating tasks…</> : <><CheckCircle2 className="mr-1 h-4 w-4" />Approve &amp; create {remaining.length} {remaining.length === 1 ? 'task' : 'tasks'}</>}
        </Button>
        <span className="text-sm text-gray-600">
          {remaining.length < tasks.length ? `${tasks.length - remaining.length} already created; the rest will be added.` : 'Nothing is created until you confirm.'} Each person gets one notification.
        </span>
      </div>
      {blocking.length > 0 && (
        <p className="flex gap-1.5 text-sm text-amber-800"><AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />Fix this first: {blocking.map((w) => w.message).join(' ')}</p>
      )}
      {progress && (
        <div className="space-y-1">
          <div className="h-2 overflow-hidden rounded-full bg-gray-100" role="progressbar" aria-valuemin={0} aria-valuemax={progress.total} aria-valuenow={progress.created}>
            <div className="h-full bg-blue-600 transition-all" style={{ width: `${Math.round((progress.created / Math.max(1, progress.total)) * 100)}%` }} />
          </div>
          <p className="text-xs text-gray-500">{progress.created} of {progress.total} created. Keep this page open; if it closes, opening the plan again continues where it stopped.</p>
        </div>
      )}
      <Dialog open={confirming} onOpenChange={setConfirming}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Create {remaining.length} {remaining.length === 1 ? 'task' : 'tasks'} in {plan.project?.name || 'the project'}?</DialogTitle>
            <DialogDescription>They are created as normal tasks with the people, dates and dependencies you set. Each person gets one notification.</DialogDescription>
          </DialogHeader>
          <ul className="space-y-1 text-sm">
            {people.map(({ m, count, hours }) => <li key={m.id} className="flex justify-between gap-3"><span>{m.name}</span><span className="tabular-nums text-gray-600">{count} {count === 1 ? 'task' : 'tasks'}, {hours} h</span></li>)}
            {nobody > 0 && <li className="flex justify-between gap-3 text-amber-800"><span>Nobody assigned</span><span className="tabular-nums">{nobody} {nobody === 1 ? 'task' : 'tasks'}</span></li>}
          </ul>
          <DialogFooter>
            <Button variant="outline" onClick={() => setConfirming(false)}>Cancel</Button>
            <Button onClick={approve}>Create tasks</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
