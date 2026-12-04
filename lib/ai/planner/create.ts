/**
 * Approving a plan: its tasks are created through the normal task code (createTask, with the same checks, assignee
 * rules and team membership as tasks made by hand), once only:
 *   - the plan moves from "ready" to "creating" in one conditional update (a second click or window gets 409);
 *   - each new task's id is saved on the plan right after it is created, so a resumed approval skips it;
 *   - just before creating a task the plan notes it, so if the run stops right after, the next run finds that task
 *     instead of making a second one;
 *   - dependencies are added with "ignore duplicates", and each person gets one notice (with a dedupe key).
 * Long plans are created over several requests (AI_PLANNER_CREATE_BATCH tasks or AI_PLANNER_CREATE_BUDGET_MS each);
 * the page asks again until every task exists, and continues after a restart the same way. If a task cannot be
 * created, the plan goes back to review with the tasks made so far kept (read-only) and the reason shown.
 */
import { HttpError, requireProject, type ApiCtx, type ProjectAccess } from '@/lib/api/context';
import { createTask } from '@/lib/task-service';
import { setTaskAssignees } from '@/lib/task-assignees';
import { notify } from '@/lib/notify';
import { PLANNER } from './config';
import { allowedAssignees, STALE_PLAN } from './plans';
import type { PlanTask } from './types';

/* eslint-disable @typescript-eslint/no-explicit-any */

// One approval at a time per plan (this server)
const shared = globalThis as { __pmPlannerCreate?: Set<string> };
const busy = (shared.__pmPlannerCreate ??= new Set<string>());

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** The task's description as employees see it: the description, then the acceptance criteria and the deliverable. */
export function taskDescription(t: PlanTask): string {
  const parts = [t.description.trim()];
  if (t.acceptance_criteria.length) parts.push(`Acceptance criteria:\n${t.acceptance_criteria.map((c) => `- ${c}`).join('\n')}`);
  if (t.deliverable.trim()) parts.push(`Deliverable: ${t.deliverable.trim()}`);
  return parts.filter(Boolean).join('\n\n').slice(0, 5000);
}

/** What stops approval before anything is created (null when it can go ahead). */
export async function approvalProblem(ctx: ApiCtx, plan: any, tasks: PlanTask[]): Promise<string | null> {
  const open = tasks.filter((t) => !t.created_task_id);
  if (!tasks.length) return 'The plan has no tasks';
  const undated = open.filter((t) => !t.start_date || !t.due_date);
  if (undated.length) return `${plural(undated.length, 'task has', 'tasks have')} no dates. Use Recalculate dates, or set them, first.`;
  const byKey = new Map(tasks.map((t) => [t.key, t]));
  const early = open.filter((t) => t.depends_on.some((d) => { const due = byKey.get(d)?.due_date; return !!due && !!t.start_date && t.start_date <= due; }));
  if (early.length) return `${plural(early.length, 'task starts', 'tasks start')} before a task ${early.length === 1 ? 'it depends' : 'they depend'} on has finished. Use Recalculate dates, or adjust the dates, first.`;
  const people = [...new Set(open.flatMap((t) => t.assignee_ids))];
  if (people.length) {
    const allowed = await allowedAssignees(ctx, plan);
    const { data: profiles } = await ctx.admin.from('user_profiles').select('id, name, is_active, is_client').in('id', people);
    const name = new Map(((profiles || []) as any[]).map((p) => [p.id, p.name || 'A team member']));
    const inactive = ((profiles || []) as any[]).filter((p) => p.is_active === false || p.is_client).map((p) => p.name);
    if (inactive.length) return `${inactive.join(', ')} ${inactive.length === 1 ? 'is' : 'are'} no longer active. Give their tasks to someone else first.`;
    const outside = people.filter((id) => !allowed.has(id));
    if (outside.length) return `${outside.map((id) => name.get(id) || 'A team member').join(', ')} can no longer be assigned by you in this project (left the team, or role changed). Give their tasks to someone else first.`;
  }
  return null;
}

/** After a run that stopped just after creating `t`: the task it made (with its people completed), if any. */
async function findCreated(ctx: ApiCtx, plan: any, t: PlanTask, access: ProjectAccess): Promise<string | null> {
  if (!t.creating) return null;
  const since = new Date(Date.parse(t.creating.since) - 5000).toISOString();
  const { data } = await ctx.admin.from('tasks').select('*').eq('project_id', plan.project_id).eq('name', t.creating.title)
    .eq('created_by', plan.approved_by || ctx.userId).gte('created_at', since).order('created_at').limit(1);
  const task = (data || [])[0];
  if (!task) return null;
  if (t.assignee_ids.length) await setTaskAssignees(ctx, task, access, t.assignee_ids, { notify: false });
  return task.id;
}

/**
 * Approves (status "ready") or continues (status "creating") the plan. Returns the plan as saved: "created" when every
 * task exists, still "creating" when more remain (the page calls again).
 */
export async function approvePlan(ctx: ApiCtx, plan: any, seenUpdatedAt?: string): Promise<any> {
  if (plan.status === 'created') throw new HttpError(409, 'The tasks of this plan have already been created');
  if (plan.status !== 'ready' && plan.status !== 'creating') throw new HttpError(409, 'Only a plan that is ready for review can be approved');
  if (busy.has(plan.id)) throw new HttpError(409, 'The tasks are already being created in another window');
  busy.add(plan.id);
  try {
    const access = await requireProject(ctx, plan.project_id, 'manage');
    if (access.project.archived_at) throw new HttpError(409, 'This project is archived. Restore it before creating tasks.');
    const tasks: PlanTask[] = ((plan.tasks || []) as PlanTask[]).map((t) => ({ ...t }));
    const problem = await approvalProblem(ctx, plan, tasks);
    if (problem) {
      // A creation that can no longer go on goes back to review, with the tasks made so far kept
      if (plan.status === 'creating') await ctx.admin.from('ai_project_plans').update({ status: 'ready', stage: 'Creation stopped', error: problem }).eq('id', plan.id).eq('status', 'creating');
      throw new HttpError(400, problem);
    }
    let current = plan;
    if (plan.status === 'ready') {
      if (seenUpdatedAt !== plan.updated_at) throw new HttpError(409, STALE_PLAN);
      const { data, error } = await ctx.admin.from('ai_project_plans')
        .update({ status: 'creating', stage: 'Creating tasks', error: null, approved_by: ctx.userId, approved_at: new Date().toISOString() })
        .eq('id', plan.id).eq('status', 'ready').eq('updated_at', plan.updated_at).select('*');
      if (error) throw error;
      if (!data?.length) throw new HttpError(409, STALE_PLAN);
      current = data[0];
    }
    const save = async (fields: Record<string, unknown>) => {
      const { data, error } = await ctx.admin.from('ai_project_plans').update(fields).eq('id', plan.id).eq('status', 'creating').select('*');
      if (error) throw error;
      if (!data?.length) throw new HttpError(409, 'This plan was changed meanwhile. Reload it.');
      current = data[0];
    };
    const total = tasks.length;
    const started = Date.now();
    let made = 0;
    for (const t of tasks) {
      if (t.created_task_id) continue;
      if (made >= PLANNER.createBatch() || Date.now() - started > PLANNER.createBudgetMs()) break;
      try {
        let id = await findCreated(ctx, current, t, access);
        if (!id) {
          t.creating = { since: new Date().toISOString(), title: t.title };
          await save({ tasks });
          const created = await createTask(ctx, {
            name: t.title, description: taskDescription(t), project_id: plan.project_id, status: 'todo', priority: t.priority,
            start_date: t.start_date, due_date: t.due_date, estimated_hours: t.estimated_hours, assignee_ids: t.assignee_ids,
          }, { access, notify: false });
          id = created.id as string;
        }
        t.created_task_id = id;
        delete t.creating;
        made += 1;
        await save({ tasks, stage: `Creating tasks (${tasks.filter((x) => x.created_task_id).length} of ${total})` });
      } catch (e) {
        // Back to review with what exists kept; the reason is shown on the plan
        // A rule the task did not meet (HttpError, or the database refusing its values) is the plan's to fix: 400
        const code = String((e as { code?: string })?.code || '');
        const fixable = (e instanceof HttpError && e.status < 500) || /^2[23]/.test(code);
        const message = e instanceof HttpError ? `"${t.title}" could not be created: ${e.message}` : `"${t.title}" could not be created${fixable ? ': one of its values was refused' : ''}. The tasks created so far are kept; fix it and approve again to continue.`;
        await ctx.admin.from('ai_project_plans').update({ status: 'ready', stage: 'Creation stopped', error: message, tasks }).eq('id', plan.id).eq('status', 'creating');
        throw new HttpError(fixable ? 400 : 500, message);
      }
    }
    if (tasks.some((t) => !t.created_task_id)) return current;

    // Every task exists: dependencies, one notice per person, done
    const idOf = new Map(tasks.map((t) => [t.key, t.created_task_id]));
    const deps = tasks.flatMap((t) => t.depends_on.map((d) => ({ task_id: idOf.get(t.key), depends_on_task_id: idOf.get(d), dependency_type: 'finish_to_start' })))
      .filter((d) => d.task_id && d.depends_on_task_id);
    if (deps.length) {
      const { error } = await ctx.admin.from('task_dependencies').upsert(deps, { onConflict: 'task_id,depends_on_task_id', ignoreDuplicates: true });
      if (error) throw error;
    }
    const perPerson = new Map<string, number>();
    for (const t of tasks) for (const id of t.assignee_ids) perPerson.set(id, (perPerson.get(id) || 0) + 1);
    const actor = ctx.user?.name || 'Your manager';
    for (const [userId, n] of perPerson) {
      await notify(ctx.admin, [userId], {
        type: 'task_assigned', title: n === 1 ? 'New task assigned to you' : `${n} new tasks assigned to you`,
        message: `${actor} assigned you ${n === 1 ? 'a task' : `${n} tasks`} in "${access.project.name}" (planned with the AI Project Planner)`,
        link: '/tasks', projectId: plan.project_id, dedupeKey: `ai-plan:${plan.id}`,
      }, ctx.userId);
    }
    await save({ status: 'created', stage: 'Tasks created', error: null, tasks });
    return current;
  } finally {
    busy.delete(plan.id);
  }
}
