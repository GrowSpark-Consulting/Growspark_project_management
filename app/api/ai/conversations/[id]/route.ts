import { api, requireManager, ok, assertUuid, HttpError, check } from '@/lib/api/context'

// GET /api/ai/conversations/[id]: one of the user's own conversations with its messages
export const GET = api<{ id: string }>(async (_request, ctx, params) => {
  requireManager(ctx)
  const id = assertUuid(params.id, 'conversation id')
  const { data: conversation } = await ctx.supabase.from('ai_conversations').select('id, title, created_at, updated_at').eq('id', id).eq('user_id', ctx.userId).maybeSingle()
  if (!conversation) throw new HttpError(404, 'Conversation not found')
  const { data: messages } = await ctx.supabase.from('ai_messages').select('id, role, content, metadata, created_at').eq('conversation_id', id).order('created_at')
  return ok({ conversation, messages: messages || [] })
})

// DELETE /api/ai/conversations/[id]: clear one of the user's own conversations
export const DELETE = api<{ id: string }>(async (_request, ctx, params) => {
  requireManager(ctx)
  const id = assertUuid(params.id, 'conversation id')
  const { data } = await ctx.supabase.from('ai_conversations').select('id').eq('id', id).eq('user_id', ctx.userId).maybeSingle()
  if (!data) throw new HttpError(404, 'Conversation not found')
  check(await ctx.supabase.from('ai_conversations').delete().eq('id', id))
  return ok({ deleted: true })
})
