import { api, ok, getScope } from '@/lib/api/context';
import { requirePlanner } from '@/lib/ai/planner/plans';

/* eslint-disable @typescript-eslint/no-explicit-any */

// GET /api/ai/planner/projects: the open projects this manager may plan (manage): every project for super admins and
// manage_all_projects; otherwise, with manage_projects, the projects they are on, lead, created or manage the account
// of (the same projects requireProject(..., 'manage') accepts).
export const GET = api(async (_request, ctx) => {
  requirePlanner(ctx);
  const all = ctx.isSuperadmin || ctx.has('manage_all_projects');
  if (!all && !ctx.has('manage_projects')) return ok([]);
  let ids: string[] | null = null;
  if (!all) {
    // The projects they belong to: getScope without its org-wide viewing right
    ids = (await getScope({ ...ctx, has: (p: string) => p !== 'view_all_projects' && ctx.has(p) })).projectIds;
    if (!ids.length) return ok([]);
  }
  let query = ctx.admin.from('projects').select('id, name, status, start_date, end_date').is('archived_at', null).neq('status', 'complete').order('name').limit(500);
  if (ids) query = query.in('id', ids);
  const { data, error } = await query;
  if (error) throw error;
  return ok(((data || []) as any[]).map((p) => ({ id: p.id, name: p.name, start_date: p.start_date, end_date: p.end_date })));
});
