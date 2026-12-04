'use client';

import { Suspense } from 'react';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import useSWR from 'swr';
import { Card, CardContent } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import { NewPlanForm } from '@/components/ai-planner/new-plan-form';
import { STATUS_LABEL } from '@/components/ai-planner/status';
import { errorMessage, jsonFetcher, timeAgo } from '@/lib/client-api';
import { cn } from '@/lib/utils';
import { Sparkles } from 'lucide-react';

/* eslint-disable @typescript-eslint/no-explicit-any */

function Planner() {
  const params = useSearchParams();
  const { data, error, isLoading } = useSWR('/api/ai/planner/plans', jsonFetcher, {
    refreshInterval: (latest: any) => ((latest?.data || []).some((p: any) => p.status === 'generating') ? 4000 : 0),
  });
  const plans: any[] = (data?.data || []).filter((p: any) => p.status !== 'discarded');
  return (
    <div className="space-y-6">
      <div>
        <h1 className="flex items-center gap-2 text-3xl font-bold text-gray-900"><Sparkles className="h-7 w-7 text-blue-600" />AI Project Planner</h1>
        <p className="mt-1 text-gray-600">Turn a requirements document into a reviewed task plan. Nothing is created until you approve it.</p>
      </div>
      <NewPlanForm initialProjectId={params.get('project') || undefined} />
      <section className="space-y-2">
        <h2 className="text-lg font-semibold text-gray-900">Your plans</h2>
        {error && <p className="text-sm text-red-600">{errorMessage(error)}</p>}
        {isLoading ? <Skeleton className="h-24" /> : plans.length === 0 ? (
          <Card><CardContent className="p-6 text-center text-gray-500">No plans yet.</CardContent></Card>
        ) : (
          <ul className="divide-y rounded-lg border bg-white" aria-label="Your plans">
            {plans.map((p) => {
              const s = STATUS_LABEL[p.status] || { label: p.status, className: 'bg-gray-100' };
              return (
                <li key={p.id}>
                  <Link href={`/manager/ai-planner/${p.id}`} className="flex flex-wrap items-center gap-x-4 gap-y-1 p-3 hover:bg-gray-50">
                    <span className="min-w-0 flex-1">
                      <span className="block truncate font-medium text-gray-900">{p.source?.file_name || 'Plan'}</span>
                      <span className="block truncate text-sm text-gray-500">{p.project?.name || 'Project'} · deadline {p.inputs?.deadline || '—'}</span>
                    </span>
                    <span className={cn('rounded-full px-2 py-0.5 text-xs font-medium', s.className)}>{s.label}</span>
                    <span className="w-28 text-right text-xs text-gray-500">{timeAgo(p.created_at)}</span>
                  </Link>
                </li>
              );
            })}
          </ul>
        )}
      </section>
    </div>
  );
}

export default function AiPlannerPage() {
  return <Suspense fallback={<Skeleton className="h-64" />}><Planner /></Suspense>;
}
