/**
 * Plans: who may use the planner, who may open a plan, the daily limits, the inputs of a new plan, and what the
 * API sends back (never the document text).
 */
import { z } from 'zod';
import { HttpError, requireManager, today, type ApiCtx } from '@/lib/api/context';
import { aiConfigured } from '../groq';
import { assignablePeople } from '@/lib/task-assignees';
import { PLANNER } from './config';
import { basicTeam } from './team';
import type { TeamMember } from './types';

/* eslint-disable @typescript-eslint/no-explicit-any */

/** Managers and super admins with AI set up on the server. Project rights are checked per project. */
export function requirePlanner(ctx: ApiCtx) {
  requireManager(ctx);
  if (!aiConfigured()) throw new HttpError(503, 'The AI planner is not set up on this server');
}

/** The plan, if the signed-in person owns it or is a super admin; otherwise 404 (its existence is not revealed). */
export async function loadPlanFor(ctx: ApiCtx, planId: string): Promise<any> {
  if (!/^[0-9a-f-]{36}$/i.test(planId)) throw new HttpError(404, 'Plan not found');
  const { data: plan } = await ctx.admin.from('ai_project_plans').select('*').eq('id', planId).maybeSingle();
  if (!plan || (plan.created_by !== ctx.userId && !ctx.isSuperadmin)) throw new HttpError(404, 'Plan not found');
  return plan;
}

/** Daily limits (plans started today, per person and for everyone) and one plan generating at a time per person. */
export async function checkLimits(ctx: ApiCtx) {
  const since = `${today()}T00:00:00Z`;
  const [mine, everyone, busy] = await Promise.all([
    ctx.admin.from('ai_project_plans').select('id', { count: 'exact', head: true }).eq('created_by', ctx.userId).gte('created_at', since),
    ctx.admin.from('ai_project_plans').select('id', { count: 'exact', head: true }).gte('created_at', since),
    ctx.admin.from('ai_project_plans').select('id', { count: 'exact', head: true }).eq('created_by', ctx.userId).eq('status', 'generating')
      .gte('updated_at', new Date(Date.now() - PLANNER.staleMs()).toISOString()),
  ]);
  if ((mine.count || 0) >= PLANNER.dailyPerUser()) throw new HttpError(429, `You have started ${PLANNER.dailyPerUser()} plans today, the daily limit. It resets tomorrow.`);
  if ((everyone.count || 0) >= PLANNER.dailyPerOrg()) throw new HttpError(429, "The organisation's AI plans for today are used up. They reset tomorrow.");
  if ((busy.count || 0) > 0) throw new HttpError(409, 'One of your plans is still being generated. Wait for it to finish first.');
}

const isoDay = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a date like 2026-12-31').refine((d) => !Number.isNaN(Date.parse(`${d}T00:00:00Z`)), 'Not a real date');

export const planInputSchema = z.object({
  project_id: z.string().uuid('Choose a project'),
  team_ids: z.array(z.string().uuid('Invalid team member')).min(1, 'Choose at least one team member').max(PLANNER.maxTeam, `At most ${PLANNER.maxTeam} team members`),
  start_date: isoDay,
  deadline: isoDay,
  notes: z.string().trim().max(PLANNER.maxNotes, `Notes can be at most ${PLANNER.maxNotes} characters`).optional().default(''),
}).refine((d) => d.deadline > d.start_date, { message: 'The deadline must be after the start date', path: ['deadline'] })
  .refine((d) => Date.parse(`${d.deadline}T00:00:00Z`) - Date.parse(`${d.start_date}T00:00:00Z`) <= 730 * 864e5, { message: 'The plan can cover at most two years', path: ['deadline'] });

export type PlanInput = z.infer<typeof planInputSchema>;

/** The new plan's inputs from the upload form (multipart fields). */
export function readPlanInput(fields: FormData): PlanInput {
  const raw = (name: string) => { const v = fields.get(name); return typeof v === 'string' ? v : undefined; };
  let team: unknown = fields.getAll('team_ids').filter((v) => typeof v === 'string');
  const single = raw('team_ids');
  if (Array.isArray(team) && team.length === 1 && single?.trim().startsWith('[')) {
    try { team = JSON.parse(single); } catch { throw new HttpError(400, 'team_ids: not a list'); }
  }
  const parsed = planInputSchema.safeParse({
    project_id: raw('project_id'), team_ids: [...new Set(team as string[])], start_date: raw('start_date'), deadline: raw('deadline'), notes: raw('notes') ?? '',
  });
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new HttpError(400, `${issue.path.join('.') || 'form'}: ${issue.message}`);
  }
  return parsed.data;
}

/** What the API returns for a plan: never the document text. `full` adds the requirements and the draft. */
export function publicPlan(plan: any, project?: { id: string; name: string } | null, full = false) {
  const analysis = plan.analysis || {};
  const sections = Array.isArray(analysis.sections) ? analysis.sections : null;
  const progress = sections
    ? { done: sections.filter((s: any) => s?.result).length, total: sections.length }
    : { done: Number(analysis.sections) || 0, total: Number(analysis.sections) || 0 };
  const base = {
    id: plan.id,
    project: project ? { id: project.id, name: project.name } : { id: plan.project_id, name: null },
    status: plan.status,
    stage: plan.stage,
    error: plan.error,
    inputs: plan.inputs,
    source: { file_name: plan.source?.file_name, pages: plan.source?.pages, chars: plan.source?.chars },
    progress,
    // Approval: tasks created so far, of all
    creation: { created: ((plan.tasks || []) as any[]).filter((t) => t?.created_task_id).length, total: ((plan.tasks || []) as any[]).length },
    approved_by: plan.approved_by || null,
    created_by: plan.created_by,
    created_at: plan.created_at,
    updated_at: plan.updated_at,
  };
  if (!full) return base;
  return { ...base, requirements: analysis.requirements || null, tasks: plan.tasks || [], warnings: plan.warnings || [], team: plan.inputs?.team || [], approved_at: plan.approved_at };
}

// ---------------------------------------------------------------- editing a ready plan

export const STALE_PLAN = 'This plan was changed in another window. The latest version is shown; make your change again.';

/** The plan's team (kept when it started; rebuilt from ids for older plans). */
export async function planTeam(admin: any, plan: any): Promise<TeamMember[]> {
  const inputs = plan.inputs || {};
  if (Array.isArray(inputs.team) && inputs.team.length) return inputs.team as TeamMember[];
  return basicTeam(admin, Array.isArray(inputs.team_ids) ? inputs.team_ids : []);
}

export function planDates(plan: any): { start_date: string; deadline: string } {
  return { start_date: String(plan.inputs?.start_date || ''), deadline: String(plan.inputs?.deadline || '') };
}

/** Who may be assigned in this plan now: the plan's team, and still assignable by this manager in the project. */
export async function allowedAssignees(ctx: ApiCtx, plan: any): Promise<Set<string>> {
  const team = new Set<string>(Array.isArray(plan.inputs?.team_ids) ? plan.inputs.team_ids : []);
  const now = await assignablePeople(ctx, plan.project_id);
  return new Set(now.map((p) => p.id).filter((id) => team.has(id)));
}

/** The full view of a plan for its page, with the team filled in for plans saved before team details were kept. */
export async function fullPlan(ctx: ApiCtx, plan: any, project?: { id: string; name: string } | null) {
  const view: any = publicPlan(plan, project, true);
  if (!view.team.length && Array.isArray(plan.inputs?.team_ids) && plan.inputs.team_ids.length) view.team = await planTeam(ctx.admin, plan);
  return view;
}

/** Saves fields only if nobody changed the plan since it was read (same updated_at, still ready); else 409. */
export async function saveIfUnchanged(admin: any, plan: any, fields: Record<string, unknown>): Promise<any> {
  const { data, error } = await admin.from('ai_project_plans').update(fields)
    .eq('id', plan.id).eq('status', 'ready').eq('updated_at', plan.updated_at).select('*');
  if (error) throw error;
  if (!data?.length) throw new HttpError(409, STALE_PLAN);
  return data[0];
}

/** Refuses edits unless the plan is ready for review and the page saw its latest version. */
export function assertEditable(plan: any, seenUpdatedAt: string) {
  if (plan.status === 'creating' || plan.status === 'created') throw new HttpError(409, 'This plan has been approved and can no longer be edited');
  if (plan.status !== 'ready') throw new HttpError(409, 'Only a plan that is ready for review can be edited');
  if (seenUpdatedAt !== plan.updated_at) throw new HttpError(409, STALE_PLAN);
}
