import { api, requireManager, ok } from '@/lib/api/context'

// GET /api/ai/conversations: the signed-in user's recent assistant conversations (own only)
export const GET = api(async (_request, ctx) => {
  requireManager(ctx)
  const { data } = await ctx.supabase.from('ai_conversations').select('id, title, created_at, updated_at')
    .eq('user_id', ctx.userId).order('updated_at', { ascending: false }).limit(20)
  return ok(data || [])
})
