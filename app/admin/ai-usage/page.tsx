'use client';

import useSWR from 'swr';
import { useState } from 'react';
import { useAuth } from '@/lib/hooks/useAuth';
import { isSuperadminProfile } from '@/lib/portal';
import { AccessDeniedPage } from '@/components/access-denied-page';
import { jsonFetcher } from '@/lib/client-api';

/* eslint-disable @typescript-eslint/no-explicit-any */
function Stat({ label, value, note }: { label: string; value: string; note?: string }) {
  return (
    <div className="rounded-lg border bg-white p-4">
      <div className="text-xs text-gray-500">{label}</div>
      <div className="mt-1 text-2xl font-semibold tabular-nums">{value}</div>
      {note && <div className="mt-1 text-xs text-gray-500">{note}</div>}
    </div>
  );
}

// Super admins: how the AI assistant is used, what it costs in tokens, and how close it runs to its limits.
export default function AiUsagePage() {
  const { userProfile, loading } = useAuth();
  const [days, setDays] = useState(7);
  const allowed = isSuperadminProfile(userProfile as any);
  const { data, error, isLoading } = useSWR(allowed ? `/api/ai/usage?days=${days}` : null, jsonFetcher);
  if (!loading && userProfile && !allowed) return <AccessDeniedPage description="Only super admins can see AI assistant usage." />;
  const d = (data as any)?.data;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold">AI assistant usage</h1>
          <p className="text-sm text-gray-600">Questions, tokens and limits. Database answers use no AI tokens.</p>
        </div>
        <label className="text-sm text-gray-600">
          Period{' '}
          <select value={days} onChange={(e) => setDays(Number(e.target.value))} className="ml-1 rounded border px-2 py-1 text-sm" aria-label="Period">
            <option value={1}>Today</option>
            <option value={7}>7 days</option>
            <option value={30}>30 days</option>
          </select>
        </label>
      </div>

      {error && <p className="text-sm text-red-700">Could not load usage. {String((error as any)?.message || '')}</p>}
      {(isLoading || loading) && !d && <p className="text-sm text-gray-500">Loading…</p>}

      {d && (
        <>
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-5" data-testid="ai-usage-stats">
            <Stat label="AI answers today" value={`${d.today.model_answers} / ${d.today.org_model_limit}`} note="Organisation daily cap" />
            <Stat label={`AI answers (${d.days} days)`} value={String(d.totals.model || 0)} note={d.avg_model_latency_ms ? `About ${(d.avg_model_latency_ms / 1000).toFixed(1)} s each` : undefined} />
            <Stat label={`Database answers (${d.days} days)`} value={String(d.totals.direct || 0)} note={`${d.totals.cached || 0} from the 2-minute cache`} />
            <Stat label={`Tokens (${d.days} days)`} value={((d.totals.input_tokens || 0) + (d.totals.output_tokens || 0)).toLocaleString()} note={`${d.totals.provider_errors || 0} AI service errors`} />
            <Stat label={`AI planner calls (${d.days} days)`} value={String(d.totals.planner || 0)} note={`Reading documents, drafting and rewriting tasks · ${d.totals.breakdown || 0} task breakdowns`} />
          </div>

          <div className="overflow-x-auto rounded-lg border bg-white">
            <table className="w-full text-sm">
              <thead className="bg-gray-50 text-left text-gray-600">
                <tr>
                  <th className="px-3 py-2">Day</th><th className="px-3 py-2">Database answers</th><th className="px-3 py-2">AI answers</th>
                  <th className="px-3 py-2">AI busy or failed</th><th className="px-3 py-2">Not found</th><th className="px-3 py-2">Tokens in / out</th>
                </tr>
              </thead>
              <tbody>
                {[...d.per_day].reverse().map((r: any) => (
                  <tr key={r.date} className="border-t">
                    <td className="px-3 py-2 whitespace-nowrap">{r.date}</td>
                    <td className="px-3 py-2 tabular-nums">{r.direct}</td>
                    <td className="px-3 py-2 tabular-nums">{r.model}</td>
                    <td className="px-3 py-2 tabular-nums">{r.unavailable}</td>
                    <td className="px-3 py-2 tabular-nums">{r.refused}</td>
                    <td className="px-3 py-2 tabular-nums whitespace-nowrap">{r.input_tokens.toLocaleString()} / {r.output_tokens.toLocaleString()}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div className="grid gap-4 lg:grid-cols-2">
            <div className="rounded-lg border bg-white p-4">
              <h2 className="mb-2 text-sm font-semibold">Busiest users</h2>
              {d.top_users.length === 0 ? <p className="text-sm text-gray-500">No questions in this period.</p> : (
                <table className="w-full text-sm">
                  <thead className="text-left text-gray-500"><tr><th className="py-1">Person</th><th className="py-1">AI</th><th className="py-1">Database</th><th className="py-1">Tokens</th></tr></thead>
                  <tbody>
                    {d.top_users.map((u: any, i: number) => (
                      <tr key={i} className="border-t"><td className="py-1">{u.name}</td><td className="py-1 tabular-nums">{u.model}</td><td className="py-1 tabular-nums">{u.direct}</td><td className="py-1 tabular-nums">{u.tokens.toLocaleString()}</td></tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
            <div className="rounded-lg border bg-white p-4 text-sm">
              <h2 className="mb-2 font-semibold">Limits</h2>
              <ul className="space-y-1 text-gray-700">
                <li>AI answers per day: {d.limits.model_per_manager} per manager, {d.limits.model_per_superadmin} per super admin, {d.limits.model_per_org} for the organisation</li>
                <li>Database answers per user per day: {d.limits.direct_per_user}</li>
                {d.limits.planner_per_user != null && <li>AI plans started per day: {d.limits.planner_per_user} per person, {d.limits.planner_per_org} for the organisation</li>}
                {d.limits.breakdown_per_user != null && <li>AI task breakdowns per day: {d.limits.breakdown_per_user} per person, {d.limits.breakdown_per_org} for the organisation</li>}
                <li>Model: {d.provider.model} on Groq{d.provider.configured ? '' : ' (no key set: AI answers are off)'}</li>
                {d.provider.reported ? (
                  <li>Groq reported {d.provider.reported.requestsLeft ?? '?'} of {d.provider.reported.requestsPerDay ?? '?'} requests left today and {d.provider.reported.tokensPerMinute ?? '?'} tokens per minute (at {new Date(d.provider.reported.updatedAt).toLocaleTimeString()})</li>
                ) : <li>Groq has not reported its limits since the server started.</li>}
              </ul>
              <p className="mt-2 text-xs text-gray-500">Change the limits on Render: AI_MODEL_DAILY_LIMIT_MANAGER, AI_MODEL_DAILY_LIMIT_SUPERADMIN, AI_ORG_MODEL_DAILY_LIMIT, AI_DIRECT_DAILY_LIMIT, AI_PLANNER_DAILY_LIMIT_USER, AI_PLANNER_DAILY_LIMIT_ORG, AI_BREAKDOWN_DAILY_LIMIT_USER, AI_BREAKDOWN_DAILY_LIMIT_ORG.</p>
            </div>
          </div>
        </>
      )}
    </div>
  );
}
