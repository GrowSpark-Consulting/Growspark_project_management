import { NextRequest } from 'next/server';
import { api, ok, assertUuid, requireProject } from '@/lib/api/context';
import { assignablePeople } from '@/lib/task-assignees';
import { requirePlanner } from '@/lib/ai/planner/plans';
import { teamSnapshot } from '@/lib/ai/planner/team';

// GET /api/ai/planner/team?project_id=: the people this manager may put in a plan for the project (the same rule as
// the task dialog), with their skills (or none listed), roles, open work and weekly hours, for the planner's form.
export const GET = api(async (request: NextRequest, ctx) => {
  requirePlanner(ctx);
  const projectId = assertUuid(request.nextUrl.searchParams.get('project_id'), 'project id');
  const access = await requireProject(ctx, projectId, 'manage');
  const people = await assignablePeople(ctx, projectId);
  const team = await teamSnapshot(ctx, projectId, people);
  const p = access.project;
  return ok({ project: { id: p.id, name: p.name, start_date: p.start_date, end_date: p.end_date }, team, me: ctx.userId });
});
