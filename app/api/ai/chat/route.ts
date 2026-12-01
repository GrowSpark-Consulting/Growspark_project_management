import { z } from 'zod'
import { api, readJson, requireManager, ok } from '@/lib/api/context'
import { ask } from '@/lib/ai/orchestrator'

const schema = z.object({
  conversationId: z.string().uuid().optional().nullable(),
  message: z.string().trim().min(1, 'Ask a question').max(1000, 'Questions are limited to 1,000 characters'),
})

// POST /api/ai/chat: ask the read-only project assistant. Super admins and managers only (the manager portal's rule);
// every answer is limited to what the user can already see there.
export const POST = api(async (request, ctx) => {
  requireManager(ctx)
  const body = await readJson(request, schema)
  return ok(await ask(ctx, body))
})
