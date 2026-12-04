import { api, ok, HttpError, readJson, requireProject } from '@/lib/api/context';

import { requirePlanner, loadPlanFor, fullPlan, planTeam, planDates, allowedAssignees, saveIfUnchanged, assertEditable } from '@/lib/ai/planner/plans';
import { resumeIfStale } from '@/lib/ai/planner/job';
import { editPlanSchema, applyEdits, PlanEditError } from '@/lib/ai/planner/edit';
import { assessPlan, rescheduleTasks, DRAFT_WARNING_CODES } from '@/lib/ai/planner/draft';
import type { PlanTask, PlanWarning } from '@/lib/ai/planner/types';

// GET /api/ai/planner/plans/[id]: the plan with its progress, requirements and draft (owner or super admin only).
// A plan cut off by a server restart is resumed here, when the page next asks for it.
export const GET = api<{ id: string }>(async (_request, ctx, params) => {
  requirePlanner(ctx);
  let plan = await loadPlanFor(ctx, params.id);
  if (await resumeIfStale(ctx.admin, plan)) plan = await loadPlanFor(ctx, params.id);
  const { data: project } = await ctx.admin.from('projects').select('id, name').eq('id', plan.project_id).maybeSingle();
  return ok(await fullPlan(ctx, plan, project));
});

// PATCH /api/ai/planner/plans/[id] { tasks, updated_at, recalculate? }: saves the manager's edits to a plan that is
// ready for review. Everything is checked again here (people, dates, dependencies, limits); with recalculate the
// dates are set again from the people, hours and dependencies. Refused (409) if the page was out of date.
export const PATCH = api<{ id: string }>(async (request, ctx, params) => {
  requirePlanner(ctx);
  const plan = await loadPlanFor(ctx, params.id);
  const body = await readJson(request, editPlanSchema);
  assertEditable(plan, body.updated_at);
  const access = await requireProject(ctx, plan.project_id, 'manage');
  const team = await planTeam(ctx.admin, plan);
  let tasks: PlanTask[];
  try {
    tasks = applyEdits((plan.tasks || []) as PlanTask[], body.tasks, await allowedAssignees(ctx, plan), planDates(plan).start_date);
  } catch (e) {
    if (e instanceof PlanEditError) throw new HttpError(400, e.message);
    throw e;
  }
  const dates = planDates(plan);
  const unclear: string[] = plan.analysis?.requirements?.unclear || [];
  const result = body.recalculate ? rescheduleTasks(tasks, team, dates, unclear) : { tasks, warnings: assessPlan(tasks, team, dates, unclear) };
  const carried = ((plan.warnings || []) as PlanWarning[]).filter((w) => (DRAFT_WARNING_CODES as readonly string[]).includes(w.code));
  const saved = await saveIfUnchanged(ctx.admin, plan, { tasks: result.tasks, warnings: [...carried, ...result.warnings] });
  return ok(await fullPlan(ctx, saved, access.project));
});

// DELETE /api/ai/planner/plans/[id]: discards a plan that has no tasks created yet (it stays listed nowhere; a plan
// being generated stops). Tasks already created are never deleted by the planner.
export const DELETE = api<{ id: string }>(async (_request, ctx, params) => {
  requirePlanner(ctx);
  const plan = await loadPlanFor(ctx, params.id);
  const createdAny = ((plan.tasks || []) as PlanTask[]).some((t) => t.created_task_id);
  if (plan.status === 'creating' || plan.status === 'created' || createdAny) {
    throw new HttpError(409, 'Tasks from this plan have been created, so it cannot be discarded. Change or delete the tasks in the project instead.');
  }
  const { data, error } = await ctx.admin.from('ai_project_plans')
    .update({ status: 'discarded', stage: 'Discarded', analysis: plan.analysis?.requirements ? { requirements: plan.analysis.requirements } : {} })
    .eq('id', plan.id).in('status', ['generating', 'ready', 'failed']).select('id');
  if (error) throw error;
  if (!data?.length) throw new HttpError(409, 'This plan was changed meanwhile. Reload it.');
  return ok({ id: plan.id, status: 'discarded' });
});
