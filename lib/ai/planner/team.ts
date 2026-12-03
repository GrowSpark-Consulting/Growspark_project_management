/**
 * The plan's team as the planner uses it: skills, roles and departments, open work and weekly hours. Taken when the
 * plan starts (with the manager's request, so workload is counted within the manager's own projects, as the AI
 * assistant does) and stored on the plan, so a run resumed after a restart has it too. Never sent to the AI.
 */
import type { ApiCtx } from '@/lib/api/context';
import { loadScope, teamWorkload } from '../insights';
import type { TeamMember } from './types';

/* eslint-disable @typescript-eslint/no-explicit-any */

export async function teamSnapshot(ctx: ApiCtx, projectId: string, people: Array<{ id: string; name: string; roles: string[] }>): Promise<TeamMember[]> {
  const ids = people.map((p) => p.id);
  if (!ids.length) return [];
  const scope = await loadScope(ctx);
  const since = new Date(Date.now() - 90 * 864e5).toISOString();
  const [workload, profiles, finished] = await Promise.all([
    // Outside the manager's workload scope (rare: linked to the project only by an assigned task): no workload figures
    teamWorkload(ctx, scope, { project_id: projectId, limit: 500 }).catch(() => ({ people: [] })),
    ctx.admin.from('user_profiles').select('id, name, skills').in('id', ids),
    ctx.admin.from('task_assignees').select('task_id, user_id').in('user_id', ids).eq('status', 'done').gte('completed_at', since).limit(5000),
  ]);
  // Recent completed work, counted within the manager's projects only
  const doneRows = (finished.data || []) as any[];
  const taskIds = [...new Set(doneRows.map((r) => r.task_id))];
  const inScope = new Set<string>();
  for (let i = 0; i < taskIds.length; i += 500) {
    const { data } = await ctx.admin.from('tasks').select('id').in('id', taskIds.slice(i, i + 500)).in('project_id', scope.projectIds);
    for (const t of (data || []) as any[]) inScope.add(t.id);
  }
  const completed = new Map<string, number>();
  for (const r of doneRows) if (inScope.has(r.task_id)) completed.set(r.user_id, (completed.get(r.user_id) || 0) + 1);

  const load = new Map(((workload as any).people || []).map((p: any) => [p.id, p]));
  const skills = new Map(((profiles.data || []) as any[]).map((p) => [p.id, Array.isArray(p.skills) ? p.skills.filter((s: unknown) => typeof s === 'string' && s.trim()) : []]));
  return people.map((p) => {
    const w: any = load.get(p.id) || {};
    return {
      id: p.id,
      name: p.name,
      skills: skills.get(p.id) || [],
      roles: (p.roles || []).filter((r) => r && r !== 'Team Member' && r !== 'No Role'),
      departments: w.departments || [],
      open_hours: Number(w.open_estimate_hours) || 0,
      open_tasks: Number(w.open_tasks) || 0,
      overdue: Number(w.overdue) || 0,
      available_hours: Number(w.available_this_week) || 40,
      availability_is_default: w.availability_is_default !== false,
      completed_90d: completed.get(p.id) || 0,
    };
  });
}

/** The team from ids alone (skills and roles; no workload), for a plan saved before snapshots were stored. */
export async function basicTeam(admin: any, ids: string[]): Promise<TeamMember[]> {
  if (!ids.length) return [];
  const [{ data: profiles }, { data: roles }] = await Promise.all([
    admin.from('user_profiles').select('id, name, skills').in('id', ids),
    admin.from('user_roles').select('user_id, roles!user_roles_role_id_fkey(name)').in('user_id', ids),
  ]);
  const roleNames = new Map<string, string[]>();
  for (const r of (roles || []) as any[]) {
    const role = Array.isArray(r.roles) ? r.roles[0] : r.roles;
    if (role?.name) roleNames.set(r.user_id, [...(roleNames.get(r.user_id) || []), role.name]);
  }
  return ((profiles || []) as any[]).map((p) => ({
    id: p.id, name: p.name || 'Team member', skills: Array.isArray(p.skills) ? p.skills : [], roles: roleNames.get(p.id) || [], departments: [],
    open_hours: 0, open_tasks: 0, overdue: 0, available_hours: 40, availability_is_default: true, completed_90d: 0,
  }));
}
