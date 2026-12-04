import { z } from 'zod';
import { api, ok, HttpError, readJson, requireProject } from '@/lib/api/context';
import { requirePlanner, loadPlanFor, fullPlan, planTeam, planDates, saveIfUnchanged, assertEditable } from '@/lib/ai/planner/plans';
import { askJson, PlannerStepError } from '@/lib/ai/planner/ai';
import { REGENERATE_SYSTEM, regenerateUser } from '@/lib/ai/planner/prompts';
import { aiOneTaskSchema } from '@/lib/ai/planner/schema';
import { skillVocabulary, suggestPeople } from '@/lib/ai/planner/match';
import { assessPlan, DRAFT_WARNING_CODES } from '@/lib/ai/planner/draft';
import { PLANNER } from '@/lib/ai/planner/config';
import type { PlanTask, PlanWarning } from '@/lib/ai/planner/types';

/* eslint-disable @typescript-eslint/no-explicit-any */

const bodySchema = z.object({
  note: z.string().trim().max(500, 'The note can be at most 500 characters').optional().default(''),
  updated_at: z.string().min(10),
});

// One regeneration at a time per plan (this server)
const shared = globalThis as { __pmPlannerRegen?: Set<string> };
const busy = (shared.__pmPlannerRegen ??= new Set<string>());

const norm = (s: string) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const CATEGORY_LIST: Record<string, string> = { frontend: 'frontend', backend: 'backend', database: 'database', api_integration: 'integrations', testing: 'testing', devops: 'backend', design: 'frontend' };

// POST /api/ai/planner/plans/[id]/tasks/[key]/regenerate { note?, updated_at }: the AI rewrites one task (title,
// description, category, skills, priority, hours, acceptance criteria, deliverable) following the manager's note.
// The task keeps its place, dependencies, people and dates; the suggested person is worked out again. The manager
// waits for this one, so it does not wait for AI capacity: when the AI is busy it says so.
export const POST = api<{ id: string; key: string }>(async (request, ctx, params) => {
  requirePlanner(ctx);
  const plan = await loadPlanFor(ctx, params.id);
  const body = await readJson(request, bodySchema);
  assertEditable(plan, body.updated_at);
  const access = await requireProject(ctx, plan.project_id, 'manage');
  const tasks = (plan.tasks || []) as PlanTask[];
  const task = tasks.find((t) => t.key === params.key);
  if (!task) throw new HttpError(404, 'That task is not in this plan');
  const used = Number(plan.analysis?.regenerations) || 0;
  if (used >= PLANNER.regenerateLimit()) throw new HttpError(429, `This plan has used its ${PLANNER.regenerateLimit()} task regenerations. Edit the task by hand.`);
  if (busy.has(plan.id)) throw new HttpError(409, 'Another task of this plan is being regenerated. Try again in a moment.');
  busy.add(plan.id);
  try {
    const team = await planTeam(ctx.admin, plan);
    const req: any = plan.analysis?.requirements || {};
    const moduleFound = (req.modules || []).find((m: any) => norm(m.name) === norm(task.module)) || null;
    const list = CATEGORY_LIST[task.category];
    const context = { module: moduleFound, objectives: (req.objectives || []).slice(0, 6), ...(list ? { [list]: (req[list] || []).slice(0, 15) } : {}) };
    const current = {
      title: task.title, description: task.description, category: task.category, required_skills: task.required_skills, priority: task.priority,
      estimated_hours: task.estimated_hours, acceptance_criteria: task.acceptance_criteria, deliverable: task.deliverable,
    };
    const result = await askJson({ admin: ctx.admin, userId: ctx.userId }, REGENERATE_SYSTEM,
      regenerateUser({ requirements: context, task: current, note: body.note, skills: skillVocabulary(team) }), aiOneTaskSchema, 900, { capacityRetries: 0 });
    const fresh = result.task;
    const updated: PlanTask = {
      ...task, title: fresh.title, description: fresh.description, category: fresh.category, required_skills: fresh.required_skills,
      priority: fresh.priority, estimated_hours: fresh.estimated_hours, acceptance_criteria: fresh.acceptance_criteria, deliverable: fresh.deliverable,
    };
    // The suggestion again, counting the hours the others already have in this plan (the people chosen stay)
    const planned = new Map<string, number>();
    for (const t of tasks) if (t.key !== task.key) for (const id of t.assignee_ids) planned.set(id, (planned.get(id) || 0) + t.estimated_hours / t.assignee_ids.length);
    updated.suggested = suggestPeople([updated], team, planned).byTask.get(task.key) || task.suggested;
    const next = tasks.map((t) => (t.key === task.key ? updated : t));
    const carried = ((plan.warnings || []) as PlanWarning[]).filter((w) => (DRAFT_WARNING_CODES as readonly string[]).includes(w.code));
    const warnings = [...carried, ...assessPlan(next, team, planDates(plan), req.unclear || [])];
    const saved = await saveIfUnchanged(ctx.admin, plan, { tasks: next, warnings, analysis: { ...(plan.analysis || {}), regenerations: used + 1 } });
    return ok(await fullPlan(ctx, saved, access.project));
  } catch (e) {
    if (e instanceof PlannerStepError) throw new HttpError(503, e.message);
    throw e;
  } finally {
    busy.delete(plan.id);
  }
});
