'use client';

import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import useSWR from 'swr';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import { PlanReview } from '@/components/ai-planner/plan-review';
import { ApprovePanel, runApproval } from '@/components/ai-planner/approve-panel';
import { STATUS_LABEL } from '@/components/ai-planner/status';
import { ApiRequestError, apiSend, errorMessage, jsonFetcher } from '@/lib/client-api';
import { cn } from '@/lib/utils';
import { AlertTriangle, CheckCircle2, Loader2 } from 'lucide-react';

/* eslint-disable @typescript-eslint/no-explicit-any */

function Generating({ plan }: { plan: any }) {
  const { done, total } = plan.progress || { done: 0, total: 0 };
  return (
    <Card>
      <CardContent className="space-y-3 p-6">
        <p className="flex items-center gap-2 font-medium text-gray-900"><Loader2 className="h-5 w-5 animate-spin text-blue-600" />{plan.stage || 'Working'}…</p>
        {total > 1 && (
          <div className="h-2 overflow-hidden rounded-full bg-gray-100" role="progressbar" aria-valuemin={0} aria-valuemax={total} aria-valuenow={done}>
            <div className="h-full bg-blue-600 transition-all" style={{ width: `${Math.round((done / total) * 100)}%` }} />
          </div>
        )}
        <p className="text-sm text-gray-600">This usually takes one to three minutes. You can leave this page; the plan keeps being generated.</p>
      </CardContent>
    </Card>
  );
}

/** A creation that is under way (or was cut off): continues it once when the page opens, and shows progress. */
function Creating({ plan, onDone }: { plan: any; onDone: (plan: any | null) => void }) {
  const [progress, setProgress] = useState(plan.creation || { created: 0, total: 0 });
  const [problem, setProblem] = useState<string | null>(null);
  const started = useRef(false);
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    runApproval(plan.id, undefined, setProgress)
      .then((done) => onDone(done))
      .catch((e) => {
        // Another window is creating them: this page follows its progress
        if (e instanceof ApiRequestError && e.status === 409) return;
        setProblem(errorMessage(e));
        onDone(null);
      });
  }, [plan.id, onDone]);
  return (
    <Card>
      <CardContent className="space-y-3 p-6">
        <p className="flex items-center gap-2 font-medium text-gray-900"><Loader2 className="h-5 w-5 animate-spin text-blue-600" />Creating tasks… {progress.created} of {progress.total}</p>
        <div className="h-2 overflow-hidden rounded-full bg-gray-100" role="progressbar" aria-valuemin={0} aria-valuemax={progress.total} aria-valuenow={progress.created}>
          <div className="h-full bg-blue-600 transition-all" style={{ width: `${Math.round((progress.created / Math.max(1, progress.total)) * 100)}%` }} />
        </div>
        {problem && <p className="text-sm text-red-700">{problem}</p>}
      </CardContent>
    </Card>
  );
}

function Created({ plan }: { plan: any }) {
  const tasks: any[] = plan.tasks || [];
  return (
    <Card>
      <CardContent className="space-y-4 p-6">
        <p className="flex items-center gap-2 text-lg font-semibold text-green-800"><CheckCircle2 className="h-6 w-6" />{tasks.length} tasks created in {plan.project?.name || 'the project'}</p>
        <p className="text-sm text-gray-600">Each person got one notification and sees their tasks in My Tasks. Change the tasks in the project from now on; this plan is kept as a record.</p>
        <Button asChild><Link href={`/projects/${plan.project?.id}`}>Open the project</Link></Button>
        <ul className="divide-y rounded-md border text-sm" aria-label="Created tasks">
          {tasks.map((t) => (
            <li key={t.key} className="flex flex-wrap items-center justify-between gap-2 p-2">
              <Link href={`/projects/${plan.project?.id}?task=${t.created_task_id}`} className="min-w-0 text-blue-700 hover:underline">{t.title}</Link>
              <span className="text-xs text-gray-500">{(t.assignee_ids || []).map((id: string) => (plan.team || []).find((m: any) => m.id === id)?.name || 'Team member').join(', ') || 'Nobody'} · due {t.due_date}</span>
            </li>
          ))}
        </ul>
      </CardContent>
    </Card>
  );
}

export default function PlanPage() {
  const { id } = useParams<{ id: string }>();
  const router = useRouter();
  const key = `/api/ai/planner/plans/${id}`;
  const { data, error, isLoading, mutate } = useSWR(key, jsonFetcher, {
    refreshInterval: (latest: any) => (['generating', 'creating'].includes(latest?.data?.status) ? 2500 : 0),
    revalidateOnFocus: false,
  });
  const [version, setVersion] = useState(0);
  const [retrying, setRetrying] = useState(false);
  const plan = data?.data;
  const s = plan ? STATUS_LABEL[plan.status] : null;
  const canDiscard = plan && ['generating', 'ready', 'failed'].includes(plan.status) && !(plan.creation?.created > 0);

  const retry = async () => {
    setRetrying(true);
    try { await apiSend(`${key}/retry`, 'POST'); await mutate(); } catch (e) { toast.error(errorMessage(e)); } finally { setRetrying(false); }
  };
  const discard = async () => {
    if (!confirm('Discard this plan? Nothing has been created from it.')) return;
    try { await apiSend(key, 'DELETE'); toast.success('Plan discarded'); router.push('/manager/ai-planner'); } catch (e) { toast.error(errorMessage(e)); }
  };
  const afterApproval = async (next: any | null) => {
    if (next) await mutate({ data: next }, { revalidate: false }); else await mutate();
    setVersion((v) => v + 1);
  };

  return (
    <div className="space-y-5">
      <div className="space-y-1">
        <Link href="/manager/ai-planner" className="text-sm text-blue-600 hover:underline">← AI Planner</Link>
        <div className="flex flex-wrap items-center gap-3">
          <h1 className="min-w-0 break-words text-2xl font-bold text-gray-900">{plan?.source?.file_name || 'Plan'}</h1>
          {s && <span className={cn('rounded-full px-2 py-0.5 text-xs font-medium', s.className)}>{s.label}</span>}
          {canDiscard && <Button size="sm" variant="ghost" className="ml-auto text-red-600" onClick={discard}>Discard plan</Button>}
        </div>
        {plan && (
          <p className="text-sm text-gray-600">
            <Link href={`/projects/${plan.project?.id}`} className="text-blue-600 hover:underline">{plan.project?.name || 'Project'}</Link>
            {' · '}{(plan.team || []).length || (plan.inputs?.team_ids || []).length} people{plan.inputs?.notes ? ` · notes: ${plan.inputs.notes}` : ''}
          </p>
        )}
      </div>

      {isLoading ? <Skeleton className="h-64" /> : error ? (
        <Card><CardContent className="p-6 text-red-700">{errorMessage(error)}</CardContent></Card>
      ) : !plan ? null : plan.status === 'generating' ? <Generating plan={plan} /> : plan.status === 'failed' ? (
        <Card>
          <CardContent className="space-y-3 p-6">
            <p className="flex items-start gap-2 text-red-800"><AlertTriangle className="mt-0.5 h-5 w-5 shrink-0" />{plan.error || 'The plan could not be generated.'}</p>
            <Button onClick={retry} disabled={retrying}>{retrying ? <><Loader2 className="mr-1 h-4 w-4 animate-spin" />Retrying…</> : 'Retry'}</Button>
            <p className="text-sm text-gray-500">Retry continues from the step that stopped; finished steps are not repeated.</p>
          </CardContent>
        </Card>
      ) : plan.status === 'creating' ? <Creating key={version} plan={plan} onDone={afterApproval} />
        : plan.status === 'created' ? <Created plan={plan} /> : plan.status === 'ready' ? (
        <>
          {plan.error && (
            <p className="flex items-start gap-2 rounded-md border border-red-200 bg-red-50 p-3 text-sm text-red-800">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
              <span>Creating the tasks stopped: {plan.error} {plan.creation?.created ? `${plan.creation.created} of ${plan.creation.total} tasks were created and are kept (shown as Created).` : ''} Fix it, then approve again to create the rest.</span>
            </p>
          )}
          <PlanReview key={version} plan={plan}
            onSaved={(next) => { void mutate({ data: next }, { revalidate: false }); }}
            onReload={async () => { await mutate(); setVersion((v) => v + 1); }}
            approveSlot={(state) => <ApprovePanel plan={plan} {...state} onDone={afterApproval} />} />
        </>
      ) : (
        <Card><CardContent className="p-6 text-gray-700">{s?.label || plan.status}.</CardContent></Card>
      )}
    </div>
  );
}
