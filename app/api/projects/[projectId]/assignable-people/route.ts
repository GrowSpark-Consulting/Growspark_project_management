import { api, ok, assertUuid } from '@/lib/api/context';
import { assignablePeople } from '@/lib/task-assignees';

// GET /api/projects/[projectId]/assignable-people: the project team with their role names, for the task
// dialog's assignee list (moved off browser queries). Who is listed follows the assignment rule the task API and
// the database enforce; the rule is in assignablePeople (lib/task-assignees.ts), also used by the AI planner.
export const GET = api<{ projectId: string }>(async (_request, ctx, params) => {
  const projectId = assertUuid(params.projectId, 'project id');
  return ok(await assignablePeople(ctx, projectId));
});
