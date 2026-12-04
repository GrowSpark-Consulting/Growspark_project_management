import { api, ok, HttpError, today, addDays } from '@/lib/api/context'
import { LIMITS } from '@/lib/ai/orchestrator'
import { providerLimits, aiModel, aiConfigured } from '@/lib/ai/groq'
import { PLANNER } from '@/lib/ai/planner/config'
import { BREAKDOWN_LIMITS } from '@/lib/ai/breakdown/service'

/* eslint-disable @typescript-eslint/no-explicit-any */
// GET /api/ai/usage?days=7: the AI assistant's and AI planner's usage for super admins: questions per day by kind, tokens, AI service
// errors, cache hits, the busiest users, the configured limits and what Groq last reported about its own limits.
export const GET = api(async (request, ctx) => {
  if (!ctx.isSuperadmin) throw new HttpError(403, 'Super admins only')
  const days = Math.min(Math.max(Number(new URL(request.url).searchParams.get('days')) || 7, 1), 30)
  const t = today()
  const since = addDays(t, -(days - 1))
  const { data } = await ctx.admin.from('ai_usage')
    .select('user_id, kind, provider, input_tokens, output_tokens, latency_ms, status, created_at')
    .gte('created_at', `${since}T00:00:00Z`).order('created_at', { ascending: false }).limit(20000)
  const rows = (data || []) as any[]

  const perDay = new Map<string, any>()
  for (let i = 0; i < days; i++) {
    const d = addDays(since, i)
    perDay.set(d, { date: d, direct: 0, model: 0, unavailable: 0, refused: 0, planner: 0, breakdown: 0, cached: 0, input_tokens: 0, output_tokens: 0, provider_errors: 0 })
  }
  const users = new Map<string, { model: number; direct: number; tokens: number }>()
  let latencySum = 0
  let latencyN = 0
  for (const r of rows) {
    const day = perDay.get(String(r.created_at).slice(0, 10))
    if (day) {
      day[r.kind] = (day[r.kind] || 0) + 1
      if (r.status === 'cached') day.cached += 1
      if (String(r.status).startsWith('provider_')) day.provider_errors += 1
      day.input_tokens += Number(r.input_tokens || 0)
      day.output_tokens += Number(r.output_tokens || 0)
    }
    const u = users.get(r.user_id) || { model: 0, direct: 0, tokens: 0 }
    if (r.kind === 'model') u.model += 1
    else if (r.kind === 'direct') u.direct += 1
    u.tokens += Number(r.input_tokens || 0) + Number(r.output_tokens || 0)
    users.set(r.user_id, u)
    if (r.kind === 'model' && r.latency_ms) { latencySum += Number(r.latency_ms); latencyN += 1 }
  }
  const topIds = [...users.entries()].sort((a, b) => b[1].model - a[1].model || b[1].direct - a[1].direct).slice(0, 10)
  const { data: profiles } = topIds.length ? await ctx.admin.from('user_profiles').select('id, name').in('id', topIds.map(([id]) => id)) : { data: [] }
  const name = new Map(((profiles || []) as any[]).map((p) => [p.id, p.name]))
  const list = [...perDay.values()]
  const totals: Record<string, number> = {}
  for (const d of list) for (const k of ['direct', 'model', 'unavailable', 'refused', 'planner', 'breakdown', 'cached', 'input_tokens', 'output_tokens', 'provider_errors']) totals[k] = (totals[k] || 0) + d[k]

  return ok({
    days, since, to: t,
    per_day: list,
    totals,
    avg_model_latency_ms: latencyN ? Math.round(latencySum / latencyN) : null,
    top_users: topIds.map(([id, u]) => ({ name: name.get(id) || 'Team member', ...u })),
    today: { model_answers: perDay.get(t)?.model || 0, org_model_limit: LIMITS.modelPerOrg() },
    limits: {
      model_per_manager: LIMITS.modelPerUserManager(), model_per_superadmin: LIMITS.modelPerUserSuperadmin(),
      direct_per_user: LIMITS.directPerUser(), model_per_org: LIMITS.modelPerOrg(),
      tool_rounds: LIMITS.toolRounds(), output_tokens: LIMITS.outputTokens(),
      planner_per_user: PLANNER.dailyPerUser(), planner_per_org: PLANNER.dailyPerOrg(),
      breakdown_per_user: BREAKDOWN_LIMITS.perUser(), breakdown_per_org: BREAKDOWN_LIMITS.perOrg(),
    },
    provider: {
      name: 'groq', model: aiModel(), configured: aiConfigured(),
      reported: providerLimits.updatedAt
        ? { requestsPerDay: providerLimits.requestsPerDay, requestsLeft: providerLimits.requestsLeft, tokensPerMinute: providerLimits.tokensPerMinute, tokensLeft: providerLimits.tokensLeft, updatedAt: new Date(providerLimits.updatedAt).toISOString() }
        : null,
    },
  })
})
