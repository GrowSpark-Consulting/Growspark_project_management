/**
 * Creating a task: the one copy of the rules, used by POST /api/tasks and by the AI Project Planner's approval
 * (so tasks the planner creates follow exactly the same checks, assignee rules, team membership and
 * notifications as tasks created by hand). Server-only.
 */
import { z } from 'zod';
import { requireProject, assertValidAssignee, HttpError, check, type ApiCtx, type ProjectAccess } from '@/lib/api/context';
import { assertCanAssign, setTaskAssignees, listAssignees, MAX_ASSIGNEES } from '@/lib/task-assignees';
import { ALL_TASK_STATUSES } from '@/lib/task-rules';

/* eslint-disable @typescript-eslint/no-explicit-any */
export const createTaskSchema = z.object({
  name: z.string().trim().min(1, 'Task name is required').max(500),
  description: z.string().max(5000).optional().nullable(),
  project_id: z.string().uuid('Invalid project ID'),
  parent_task_id: z.string().uuid().optional().nullable(),
  status: z.enum(ALL_TASK_STATUSES).optional(),
  priority: z.enum(['low', 'medium', 'high', 'urgent']).optional(),
  start_date: z.string().optional().nullable(),
  due_date: z.string().optional().nullable(),
  estimated_hours: z.number().min(0).max(10000).optional().nullable(),
  assigned_to: z.string().uuid('Invalid assignee ID').optional().nullable(),
  // Several assignees on the one task (takes the place of assigned_to when given)
  assignee_ids: z.array(z.string().uuid('Invalid assignee ID')).max(MAX_ASSIGNEES).optional(),
  reviewer_id: z.string().uuid('Invalid reviewer ID').optional().nullable(),
}).refine((d) => !(d.start_date && d.due_date) || d.due_date >= d.start_date, {
  message: 'Due date cannot be before start date', path: ['due_date'],
});

export type CreateTaskInput = z.infer<typeof createTaskSchema>;

export interface CreateTaskOptions {
  /** The project access already checked by the caller (saves checking it again for each of many tasks). */
  access?: ProjectAccess;
  /** false: do not send the "New task assigned to you" notice (the caller sends one summary instead). */
  notify?: boolean;
}

/**
 * Create a task or subtask (any project team member) with its assignees. Returns the task with its assignees,
 * in the shape POST /api/tasks has always returned. Throws HttpError for anything not allowed.
 */
export async function createTask(ctx: ApiCtx, body: CreateTaskInput, opts: CreateTaskOptions = {}) {
  const access = opts.access ?? await requireProject(ctx, body.project_id, 'contribute');
  if (access.project?.id !== body.project_id) throw new HttpError(400, 'Project access does not match the task');

  if (body.parent_task_id) {
    const { data: parent } = await ctx.admin
      .from('tasks').select('id, project_id, parent_task_id').eq('id', body.parent_task_id).maybeSingle();
    if (!parent || parent.project_id !== body.project_id) throw new HttpError(400, 'Parent task must be in the same project');
    if (parent.parent_task_id) throw new HttpError(400, 'Subtasks cannot have their own subtasks');
  }
  // Employees assign tasks to themselves only; a project manager can assign themselves and people below them in the
  // role hierarchy (lib/task-assignees.ts). Checked before anything is created.
  const assigneeIds = [...new Set(body.assignee_ids ?? (body.assigned_to ? [body.assigned_to] : []))];
  if (assigneeIds.length > 0) await assertCanAssign(ctx, access, body.project_id, assigneeIds, body.reviewer_id);
  if (body.reviewer_id) {
    // The reviewer is chosen by a project manager only (also enforced by the database, G-1)
    if (!access.canManage) throw new HttpError(403, 'Only a project manager can choose the reviewer');
    await assertValidAssignee(ctx, body.project_id, body.reviewer_id);
    if (assigneeIds.includes(body.reviewer_id)) throw new HttpError(400, 'The reviewer cannot be the person assigned to the task');
  }

  // Employees can't create tasks directly in review/done states
  let status = body.status === 'backlog' || !body.status ? 'todo' : body.status === 'blocked' ? 'on_hold' : body.status;
  if (!access.canManage && ['review', 'changes_requested', 'done'].includes(status)) status = 'todo';

  const task = check(await ctx.supabase
    .from('tasks')
    .insert({
      name: body.name,
      description: body.description || null,
      project_id: body.project_id,
      parent_task_id: body.parent_task_id || null,
      status,
      priority: body.priority || 'medium',
      start_date: body.start_date || null,
      due_date: body.due_date || null,
      estimated_hours: body.estimated_hours ?? null,
      remaining_hours: body.estimated_hours ?? null,
      actual_hours: 0,
      created_by: ctx.userId,
      assigned_to: null, // the assignees are added below, one row each (the first becomes assigned_to)
      reviewer_id: body.reviewer_id || null,
    })
    .select(`*, created_by_user:user_profiles!created_by(id, name, email), assigned_to_user:user_profiles!assigned_to(id, name, email), project:projects(id, name)`)
    .single());

  // Creator joins the team if not already a member
  const { data: existing } = await ctx.admin
    .from('project_assignments').select('id, removed_at')
    .eq('project_id', body.project_id).eq('user_id', ctx.userId).maybeSingle();
  if (!existing) {
    await ctx.admin.from('project_assignments').insert({
      project_id: body.project_id, user_id: ctx.userId, role_in_project: 'collaborator', assigned_by: ctx.userId,
    });
  } else if (existing.removed_at) {
    await ctx.admin.from('project_assignments').update({ removed_at: null }).eq('id', existing.id);
  }

  if (assigneeIds.length > 0) {
    await setTaskAssignees(ctx, task, access, assigneeIds, { notify: opts.notify });
    const { data: fresh } = await ctx.admin.from('tasks').select('assigned_to, progress_percent').eq('id', task.id).maybeSingle();
    if (fresh) Object.assign(task, fresh);
  }
  const assignees = (await listAssignees(ctx.admin, [task.id])).get(task.id) || [];
  return { ...task, assignees } as any;
}
