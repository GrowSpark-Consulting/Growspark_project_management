import { api, ok, readJson, assertUuid } from '@/lib/api/context';
import { confirmBreakdown } from '@/lib/ai/breakdown/service';
import { confirmSchema } from '@/lib/ai/breakdown/shape';

// POST /api/tasks/[taskId]/ai-breakdown/confirm { breakdown_id, subtasks: [{ title, description, estimated_hours,
// priority, depends_on: [positions] }] }: creates the reviewed subtasks under the task, all or nothing, once.
// 201 with the new subtasks; 200 with the same subtasks when this suggestion was already created; 409 while it is
// being created or when some of the subtasks were just created another way.
export const POST = api<{ taskId: string }>(async (request, ctx, params) => {
  const taskId = assertUuid(params.taskId, 'task ID');
  const body = await readJson(request, confirmSchema);
  const result = await confirmBreakdown(ctx, taskId, body);
  return ok(result, result.replay ? 200 : 201);
});
