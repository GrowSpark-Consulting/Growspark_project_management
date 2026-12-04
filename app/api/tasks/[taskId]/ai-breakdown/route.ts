import { z } from 'zod';
import { api, ok, readJson, assertUuid } from '@/lib/api/context';
import { generateBreakdown } from '@/lib/ai/breakdown/service';

const bodySchema = z.object({ hint: z.string().trim().max(500, 'The hint can be at most 500 characters').optional().default('') });

// POST /api/tasks/[taskId]/ai-breakdown { hint? }: AI-suggested subtasks for the task (anyone who may contribute to
// its project; not for subtasks). Creates nothing. Answers { insufficient: false, breakdown_id, subtasks, assignees,
// due_date } or { insufficient: true, reason, questions }. 429 when the daily limit is reached; 503 when the AI is
// busy or its answer cannot be used. See lib/ai/breakdown/service.ts.
export const POST = api<{ taskId: string }>(async (request, ctx, params) => {
  const taskId = assertUuid(params.taskId, 'task ID');
  const body = await readJson(request, bodySchema);
  return ok(await generateBreakdown(ctx, taskId, body.hint));
});
