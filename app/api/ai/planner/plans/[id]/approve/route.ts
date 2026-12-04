import { z } from 'zod';
import { api, ok, readJson } from '@/lib/api/context';
import { requirePlanner, loadPlanFor, fullPlan } from '@/lib/ai/planner/plans';
import { approvePlan } from '@/lib/ai/planner/create';

const bodySchema = z.object({ updated_at: z.string().min(10).optional() });

// POST /api/ai/planner/plans/[id]/approve { updated_at }: creates the plan's tasks (owner or super admin who manages
// the project), once only. Answers 200 when every task exists ("created"), 202 when more remain ("creating"): the
// page calls again, without updated_at, to continue. See lib/ai/planner/create.ts.
export const POST = api<{ id: string }>(async (request, ctx, params) => {
  requirePlanner(ctx);
  const plan = await loadPlanFor(ctx, params.id);
  const body = await readJson(request, bodySchema);
  const saved = await approvePlan(ctx, plan, body.updated_at);
  const { data: project } = await ctx.admin.from('projects').select('id, name').eq('id', saved.project_id).maybeSingle();
  return ok(await fullPlan(ctx, saved, project), saved.status === 'created' ? 200 : 202);
});
