/**
 * AI Smart Task Breakdown (server). Anyone who may contribute to a task's project (employees and managers; not
 * clients) can ask the AI to split a top-level task into subtasks, review them, and create them under the task.
 *   - generate: access, daily limits, one at a time per person; the AI gets the task, the project, existing
 *     subtasks and the assignee's role and skills (no names); its answer is checked (lib/ai/breakdown/shape.ts).
 *   - confirm: everything checked again; the subtasks are created through the normal task code (createTask, with its
 *     assignment rules) under the task, in order, with the parent's due date and the dependencies; all or nothing;
 *     one notice per person; never twice (same suggestion, two windows, or a restart in between).
 */
import { randomUUID } from 'crypto';
import { HttpError, requireTask, today, type ApiCtx, type ProjectAccess } from '@/lib/api/context';
import { createTask } from '@/lib/task-service';
import { listAssignees, roleLevels } from '@/lib/task-assignees';
import { notify } from '@/lib/notify';
import { aiConfigured } from '../groq';
import { askJson, PlannerStepError } from '../planner/ai';
import { aiBreakdownSchema, normalizeSubtasks, confirmProblem, BREAKDOWN_SYSTEM, breakdownUser, type ConfirmInput } from './shape';

/* eslint-disable @typescript-eslint/no-explicit-any */

const num = (name: string, fallback: number) => Number(process.env[name]) || fallback;
export const BREAKDOWN_LIMITS = {
  perUser: () => num('AI_BREAKDOWN_DAILY_LIMIT_USER', 10),
  perOrg: () => num('AI_BREAKDOWN_DAILY_LIMIT_ORG', 150),
  outputTokens: () => num('AI_BREAKDOWN_OUTPUT_TOKENS', 1800),
};
const REMEMBER_MS = 60 * 60 * 1000;
const RECENT_MS = 10 * 60 * 1000;

// Suggestions shown in the last hour (one server), and who is waiting for one
type Memo = { userId: string; taskId: string; state: 'open' | 'creating' | 'done'; result?: any[]; at: number };
const shared = globalThis as { __pmBreakdowns?: Map<string, Memo>; __pmBreakdownBusy?: Set<string> };
const memos = (shared.__pmBreakdowns ??= new Map<string, Memo>());
const busy = (shared.__pmBreakdownBusy ??= new Set<string>());
function forgetOld() {
  const cutoff = Date.now() - REMEMBER_MS;
  for (const [id, m] of memos) if (m.at < cutoff) memos.delete(id);
}

const norm = (s: string) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

/** The task, if the person may add subtasks to it (a top-level task in a project they contribute to). */
async function loadParent(ctx: ApiCtx, taskId: string): Promise<{ task: any; access: ProjectAccess }> {
  const { task, access } = await requireTask(ctx, taskId, 'contribute');
  if (task.parent_task_id) throw new HttpError(400, 'This is already a subtask. Break down its parent task instead.');
  return { task, access };
}

/**
 * Who the subtasks go to: the parent's assignees this person may assign (the task rules): an employee gets the
 * subtasks of their own task; a manager's go to the parent's assignees below them (and themselves); a super admin's
 * to all of them. Inactive people are left out.
 */
async function subtaskAssignees(ctx: ApiCtx, task: any, access: ProjectAccess): Promise<Array<{ id: string; name: string }>> {
  const rows = (await listAssignees(ctx.admin, [task.id])).get(task.id) || [];
  let ids = rows.length ? rows.map((r: any) => r.user_id) : task.assigned_to ? [task.assigned_to] : [];
  if (!ids.length) return [];
  if (!ctx.isSuperadmin) {
    if (!access.canManage) ids = ids.includes(ctx.userId) ? [ctx.userId] : [];
    else {
      const levels = await roleLevels(ctx.admin, [ctx.userId, ...ids]);
      const mine = levels.get(ctx.userId) ?? 0;
      ids = ids.filter((id: string) => id === ctx.userId || (levels.get(id) ?? 0) < mine);
    }
  }
  if (!ids.length) return [];
  const { data } = await ctx.admin.from('user_profiles').select('id, name, is_active, is_client').in('id', ids);
  return ((data || []) as any[]).filter((p) => p.is_active !== false && !p.is_client).map((p) => ({ id: p.id, name: p.name || 'Team member' }));
}

async function checkLimits(ctx: ApiCtx) {
  const since = `${today()}T00:00:00Z`;
  const [mine, all] = await Promise.all([
    ctx.admin.from('ai_usage').select('id', { count: 'exact', head: true }).eq('kind', 'breakdown').eq('status', 'ok').eq('user_id', ctx.userId).gte('created_at', since),
    ctx.admin.from('ai_usage').select('id', { count: 'exact', head: true }).eq('kind', 'breakdown').eq('status', 'ok').gte('created_at', since),
  ]);
  if ((mine.count || 0) >= BREAKDOWN_LIMITS.perUser()) throw new HttpError(429, `You have used your ${BREAKDOWN_LIMITS.perUser()} AI task breakdowns for today. They reset tomorrow; you can still add subtasks by hand.`);
  if ((all.count || 0) >= BREAKDOWN_LIMITS.perOrg()) throw new HttpError(429, "The organisation's AI task breakdowns for today are used up. They reset tomorrow.");
}

/** What the AI is told about the task (no names, no e-mail addresses). */
async function context(ctx: ApiCtx, task: any, access: ProjectAccess) {
  const assigneeIds = ((await listAssignees(ctx.admin, [task.id])).get(task.id) || []).map((r: any) => r.user_id);
  const [subs, roles, profiles] = await Promise.all([
    ctx.admin.from('tasks').select('name').eq('parent_task_id', task.id).limit(30),
    assigneeIds.length ? ctx.admin.from('user_roles').select('user_id, roles!user_roles_role_id_fkey(name)').in('user_id', assigneeIds) : Promise.resolve({ data: [] }),
    assigneeIds.length ? ctx.admin.from('user_profiles').select('id, skills').in('id', assigneeIds) : Promise.resolve({ data: [] }),
  ]);
  const roleNames = [...new Set(((roles.data || []) as any[]).map((r) => (Array.isArray(r.roles) ? r.roles[0] : r.roles)?.name).filter((n) => n && n !== 'No Role'))];
  const skills = [...new Set(((profiles.data || []) as any[]).flatMap((p) => (Array.isArray(p.skills) ? p.skills : [])))].slice(0, 20);
  const p = access.project || {};
  return {
    task: {
      title: task.name, description: String(task.description || '').slice(0, 3000), priority: task.priority,
      estimated_hours: task.estimated_hours != null ? Number(task.estimated_hours) : null, status: task.status,
    },
    project: { name: p.name, description: String(p.description || '').slice(0, 600) },
    existing: ((subs.data || []) as any[]).map((s) => s.name).filter(Boolean),
    assignee: assigneeIds.length ? { roles: roleNames, skills } : null,
  };
}

/** Suggests subtasks for the task. Creates nothing (apart from the usage record). */
export async function generateBreakdown(ctx: ApiCtx, taskId: string, hint: string) {
  if (!aiConfigured()) throw new HttpError(503, 'AI is not set up on this server');
  const { task, access } = await loadParent(ctx, taskId);
  await checkLimits(ctx);
  if (busy.has(ctx.userId)) throw new HttpError(409, 'A breakdown is already being prepared for you. Wait for it to finish.');
  busy.add(ctx.userId);
  try {
    const info = await context(ctx, task, access);
    const answer = await askJson({ admin: ctx.admin, userId: ctx.userId, kind: 'breakdown' }, BREAKDOWN_SYSTEM,
      breakdownUser({ ...info, hint }), aiBreakdownSchema, BREAKDOWN_LIMITS.outputTokens(), { capacityRetries: 0 });
    if (answer.insufficient) {
      return { insufficient: true, reason: answer.reason || 'The task does not say enough to break it down without guessing.', questions: answer.questions };
    }
    const { subtasks } = normalizeSubtasks(answer.subtasks, info.existing);
    if (!subtasks.length) throw new HttpError(503, 'The AI did not suggest any new subtasks. Try again, or add a hint.');
    forgetOld();
    const id = randomUUID();
    memos.set(id, { userId: ctx.userId, taskId: task.id, state: 'open', at: Date.now() });
    return {
      insufficient: false, breakdown_id: id, subtasks,
      assignees: await subtaskAssignees(ctx, task, access),
      due_date: task.due_date ? String(task.due_date).slice(0, 10) : null,
    };
  } catch (e) {
    if (e instanceof PlannerStepError) throw new HttpError(503, e.message);
    throw e;
  } finally {
    busy.delete(ctx.userId);
  }
}

/** Creates the confirmed subtasks under the task (all or nothing, once). */
export async function confirmBreakdown(ctx: ApiCtx, taskId: string, body: ConfirmInput): Promise<{ subtasks: any[]; replay: boolean }> {
  const { task, access } = await loadParent(ctx, taskId);
  const problem = confirmProblem(body.subtasks);
  if (problem) throw new HttpError(400, problem);
  forgetOld();
  const memo = memos.get(body.breakdown_id);
  if (memo && (memo.userId !== ctx.userId || memo.taskId !== task.id)) throw new HttpError(409, 'These suggestions belong to another task. Generate them again.');
  if (memo?.state === 'done') return { subtasks: memo.result || [], replay: true };
  if (memo?.state === 'creating') throw new HttpError(409, 'These subtasks are already being created.');
  memos.set(body.breakdown_id, { userId: ctx.userId, taskId: task.id, state: 'creating', at: Date.now() });
  try {
    // The same subtasks created a moment ago (another window, or before a restart): not again
    const { data: recent } = await ctx.admin.from('tasks').select('id, name, status, priority, estimated_hours, due_date, assigned_to, display_order')
      .eq('parent_task_id', task.id).eq('created_by', ctx.userId).gte('created_at', new Date(Date.now() - RECENT_MS).toISOString());
    const recentByTitle = new Map(((recent || []) as any[]).map((r) => [norm(r.name), r]));
    const repeats = body.subtasks.filter((s) => recentByTitle.has(norm(s.title)));
    if (repeats.length === body.subtasks.length) {
      const result = body.subtasks.map((s) => recentByTitle.get(norm(s.title)));
      memos.set(body.breakdown_id, { userId: ctx.userId, taskId: task.id, state: 'done', result, at: Date.now() });
      return { subtasks: result, replay: true };
    }
    if (repeats.length) throw new HttpError(409, `"${repeats[0].title}" was just created under this task. Reload the task to see the subtasks already there.`);

    const assignees = await subtaskAssignees(ctx, task, access);
    const due = task.due_date ? String(task.due_date).slice(0, 10) : null;
    const made: any[] = [];
    try {
      for (const [i, s] of body.subtasks.entries()) {
        const t = await createTask(ctx, {
          name: s.title, description: s.description || null, project_id: task.project_id, parent_task_id: task.id, status: 'todo',
          priority: s.priority, estimated_hours: s.estimated_hours, due_date: due, assignee_ids: assignees.map((a) => a.id),
        }, { access, notify: false });
        made.push(t);
        await ctx.admin.from('tasks').update({ display_order: i + 1 }).eq('id', t.id);
      }
    } catch (e) {
      // All or nothing: remove what this request made
      if (made.length) await ctx.admin.from('tasks').delete().in('id', made.map((t) => t.id));
      const reason = e instanceof HttpError ? e.message : 'a subtask could not be saved';
      throw new HttpError(e instanceof HttpError && e.status < 500 ? e.status : 500, `No subtasks were created: ${reason}.`);
    }
    const deps = body.subtasks.flatMap((s, i) => s.depends_on.map((d) => ({ task_id: made[i].id, depends_on_task_id: made[d - 1].id, dependency_type: 'finish_to_start' })));
    if (deps.length) await ctx.admin.from('task_dependencies').upsert(deps, { onConflict: 'task_id,depends_on_task_id', ignoreDuplicates: true });
    const actor = ctx.user?.name || 'A teammate';
    await notify(ctx.admin, assignees.map((a) => a.id), {
      type: 'task_assigned', title: `${made.length} new ${made.length === 1 ? 'subtask' : 'subtasks'} for you`,
      message: `${actor} split "${task.name}" into ${made.length} ${made.length === 1 ? 'subtask' : 'subtasks'} for you`,
      link: `/projects/${task.project_id}?task=${task.id}`, projectId: task.project_id, dedupeKey: `ai-breakdown:${body.breakdown_id}`,
    }, ctx.userId);
    const result = made.map((t, i) => ({ id: t.id, name: t.name, status: t.status, priority: t.priority, estimated_hours: t.estimated_hours, due_date: t.due_date, assigned_to: t.assigned_to, display_order: i + 1 }));
    memos.set(body.breakdown_id, { userId: ctx.userId, taskId: task.id, state: 'done', result, at: Date.now() });
    return { subtasks: result, replay: false };
  } catch (e) {
    // Not created: the same suggestion may be confirmed again
    if (memos.get(body.breakdown_id)?.state === 'creating') memos.delete(body.breakdown_id);
    throw e;
  }
}
