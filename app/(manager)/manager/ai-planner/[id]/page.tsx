'use client';

import { useState } from 'react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import useSWR from 'swr';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import { PlanReview } from '@/components/ai-planner/plan-review';
import { apiSend, errorMessage, jsonFetcher } from '@/lib/client-api';
import { cn } from '@/lib/utils';
import { AlertTriangle, Loader2 } from 'lucide-react';
import { STATUS_LABEL } from '@/components/ai-planner/status';

/* eslint-disable @typescript-eslint/no-explicit-any */

function Progress({ plan }: { plan: any }) {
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

export default function PlanPage() {
  const { id } = useParams<{ id: string }>();
  const key = `/api/ai/planner/plans/${id}`;
  const { data, error, isLoading, mutate } = useSWR(key, jsonFetcher, {
    refreshInterval: (latest: any) => (latest?.data?.status === 'generating' ? 2500 : 0),
    revalidateOnFocus: false,
  });
  const [version, setVersion] = useState(0);
  const [retrying, setRetrying] = useState(false);
  const plan = data?.data;
  const s = plan ? STATUS_LABEL[plan.status] : null;

  const retry = async () => {
    setRetrying(true);
    try { await apiSend(`${key}/retry`, 'POST'); await mutate(); } catch (e) { toast.error(errorMessage(e)); } finally { setRetrying(false); }
  };

  return (
    <div className="space-y-5">
      <div className="space-y-1">
        <Link href="/manager/ai-planner" className="text-sm text-blue-600 hover:underline">← AI Planner</Link>
        <div className="flex flex-wrap items-center gap-3">
          <h1 className="min-w-0 break-words text-2xl font-bold text-gray-900">{plan?.source?.file_name || 'Plan'}</h1>
          {s && <span className={cn('rounded-full px-2 py-0.5 text-xs font-medium', s.className)}>{s.label}</span>}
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
      ) : !plan ? null : plan.status === 'generating' ? <Progress plan={plan} /> : plan.status === 'failed' ? (
        <Card>
          <CardContent className="space-y-3 p-6">
            <p className="flex items-start gap-2 text-red-800"><AlertTriangle className="mt-0.5 h-5 w-5 shrink-0" />{plan.error || 'The plan could not be generated.'}</p>
            <Button onClick={retry} disabled={retrying}>{retrying ? <><Loader2 className="mr-1 h-4 w-4 animate-spin" />Retrying…</> : 'Retry'}</Button>
            <p className="text-sm text-gray-500">Retry continues from the step that stopped; finished steps are not repeated.</p>
          </CardContent>
        </Card>
      ) : plan.status === 'ready' ? (
        <PlanReview key={version} plan={plan}
          onSaved={(next) => { void mutate({ data: next }, { revalidate: false }); }}
          onReload={async () => { await mutate(); setVersion((v) => v + 1); }}
          approveSlot={({ tasks }) => (
            <div className="flex flex-wrap items-center gap-3 rounded-lg border bg-white p-4">
              <Button disabled>Approve &amp; create {tasks.length} tasks</Button>
              <span className="text-sm text-gray-500">Approving and creating the tasks arrives in the next update. Your edits are saved.</span>
            </div>
          )} />
      ) : (
        <Card><CardContent className="p-6 text-gray-700">{s?.label || plan.status}.</CardContent></Card>
      )}
    </div>
  );
}
