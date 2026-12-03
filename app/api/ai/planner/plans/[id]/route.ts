import { api, ok } from '@/lib/api/context';
import { requirePlanner, loadPlanFor, publicPlan } from '@/lib/ai/planner/plans';
import { resumeIfStale } from '@/lib/ai/planner/job';

// GET /api/ai/planner/plans/[id]: the plan with its progress, requirements and draft (owner or super admin only).
// A plan cut off by a server restart is resumed here, when the page next asks for it.
export const GET = api<{ id: string }>(async (_request, ctx, params) => {
  requirePlanner(ctx);
  let plan = await loadPlanFor(ctx, params.id);
  if (await resumeIfStale(ctx.admin, plan)) plan = await loadPlanFor(ctx, params.id);
  const { data: project } = await ctx.admin.from('projects').select('id, name').eq('id', plan.project_id).maybeSingle();
  return ok(publicPlan(plan, project, true));
});
