import { NextRequest } from 'next/server';
import { api, ok, HttpError, requireProject } from '@/lib/api/context';
import { readUpload } from '@/lib/files';
import { assignablePeople } from '@/lib/task-assignees';
import { readPdf } from '@/lib/ai/planner/extract';
import { teamSnapshot } from '@/lib/ai/planner/team';
import { requirePlanner, checkLimits, readPlanInput, publicPlan } from '@/lib/ai/planner/plans';
import { startPlanJob, resumeIfStale } from '@/lib/ai/planner/job';

/* eslint-disable @typescript-eslint/no-explicit-any */

// POST /api/ai/planner/plans (multipart): file (PDF), project_id, team_ids (JSON list or repeated), start_date,
// deadline, notes. Checks the manager, the project, the team and the file, then starts generating in the
// background and answers 202 with the plan; the page polls GET /api/ai/planner/plans/[id] for progress.
export const POST = api(async (request: NextRequest, ctx) => {
  requirePlanner(ctx);
  await checkLimits(ctx);
  const { file, fields } = await readUpload(request);
  const input = readPlanInput(fields);
  const access = await requireProject(ctx, input.project_id, 'manage');
  if (access.project.archived_at) throw new HttpError(409, 'This project is archived. Restore it before planning.');

  // The team: only people this manager may assign in this project (same rule as the task dialog)
  const people = await assignablePeople(ctx, input.project_id);
  const allowed = new Set(people.map((p) => p.id));
  const refused = input.team_ids.filter((id) => !allowed.has(id));
  if (refused.length) {
    throw new HttpError(400, `${refused.length === 1 ? 'One selected person is' : `${refused.length} selected people are`} not on this project team or not below you in the role hierarchy. Add them to the team first, or choose others.`);
  }

  const doc = await readPdf(file);
  // Skills, roles, open work and weekly hours of the team now (kept on the plan; never sent to the AI)
  const team = await teamSnapshot(ctx, input.project_id, people.filter((p) => input.team_ids.includes(p.id)));
  const { data: plan, error } = await ctx.admin.from('ai_project_plans').insert({
    project_id: input.project_id,
    created_by: ctx.userId,
    status: 'generating',
    stage: 'Reading the document',
    inputs: { team_ids: input.team_ids, start_date: input.start_date, deadline: input.deadline, notes: input.notes, team },
    source: { file_name: doc.fileName, pages: doc.pages, chars: doc.chars, sha256: doc.sha256, sections: doc.sections.length },
    // The text is kept only while the plan is generated (and for Retry after a failure), then removed
    analysis: { sections: doc.sections.map((text) => ({ text })) },
  }).select('*').single();
  if (error || !plan) throw error || new HttpError(500, 'Could not start the plan');
  startPlanJob(plan.id);
  return ok(publicPlan(plan, access.project), 202);
});

// GET /api/ai/planner/plans[?project_id=]: your plans, newest first (super admins: everyone's)
export const GET = api(async (request: NextRequest, ctx) => {
  requirePlanner(ctx);
  const projectId = request.nextUrl.searchParams.get('project_id');
  let query = ctx.admin.from('ai_project_plans')
    .select('id, project_id, created_by, status, stage, error, inputs, source, analysis, created_at, updated_at')
    .order('created_at', { ascending: false }).limit(50);
  if (!ctx.isSuperadmin) query = query.eq('created_by', ctx.userId);
  if (projectId) {
    if (!/^[0-9a-f-]{36}$/i.test(projectId)) throw new HttpError(400, 'Invalid project id');
    query = query.eq('project_id', projectId);
  }
  const { data, error } = await query;
  if (error) throw error;
  const plans = (data || []) as any[];
  await Promise.all(plans.map((p) => resumeIfStale(ctx.admin, p)));
  const projectIds = [...new Set(plans.map((p) => p.project_id))];
  const { data: projects } = projectIds.length ? await ctx.admin.from('projects').select('id, name').in('id', projectIds) : { data: [] };
  const byId = new Map(((projects || []) as any[]).map((p) => [p.id, p]));
  return ok(plans.map((p) => publicPlan(p, byId.get(p.project_id))));
});
