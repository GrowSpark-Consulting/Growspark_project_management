import { api, ok, HttpError, requireProject } from '@/lib/api/context';
import { requirePlanner, loadPlanFor, fullPlan } from '@/lib/ai/planner/plans';
import { startPlanJob } from '@/lib/ai/planner/job';

// POST /api/ai/planner/plans/[id]/retry: continue a failed plan from the step that failed (steps already done are
// not asked again). The project right is checked again, as it may have changed since the plan was started.
export const POST = api<{ id: string }>(async (_request, ctx, params) => {
  requirePlanner(ctx);
  const plan = await loadPlanFor(ctx, params.id);
  if (plan.status !== 'failed') throw new HttpError(409, plan.status === 'generating' ? 'This plan is already being generated' : 'Only a plan that stopped with an error can be retried');
  const access = await requireProject(ctx, plan.project_id, 'manage');
  const { data, error } = await ctx.admin.from('ai_project_plans')
    .update({ status: 'generating', stage: 'Retrying', error: null })
    .eq('id', plan.id).eq('status', 'failed').select('*');
  if (error) throw error;
  if (!data?.length) throw new HttpError(409, 'This plan was changed meanwhile. Reload it.');
  startPlanJob(plan.id);
  return ok(await fullPlan(ctx, data[0], access.project), 202);
});
