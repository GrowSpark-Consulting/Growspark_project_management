// AI Project Planner. Real users, real Next.js server (port 3100), real local database.
// Usage: node tests/local-e2e/ai-planner.mjs (after the seed).
// Phase 1 (foundations): the ai_project_plans table and its rules in the database (only the owner and super admins
// see or change a plan; nobody creates a plan in someone else's name; status values are checked; updated_at moves),
// the 'planner' kind in ai_usage, and task creation through the shared createTask() (lib/task-service.ts) answering
// exactly as POST /api/tasks did before.
import fs from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import { loadEnv, adminClient, signIn, call, payload, Report, isoDate } from './lib.mjs';
import { seed, IDS, PERSONAS } from './seed.mjs';

const report = new Report('AI Project Planner');
const RUN = Date.now().toString(36);
const env = loadEnv();
const admin = adminClient(env);
const S = {};
const step = async (id, fn) => { try { await fn(); } catch (e) { report.error(id, e); } };
const api = (who, method, urlPath, body) => call(env, who ? S[who] : null, method, urlPath, body);
const created = { plans: [], tasks: [] };

function readEnvVar(name) {
  const file = path.join(process.cwd(), process.env.LOCAL_ENV_FILE || '.env.development.local');
  if (!fs.existsSync(file)) return '';
  const m = fs.readFileSync(file, 'utf8').match(new RegExp(`^\\s*${name}\\s*=\\s*(.*)\\s*$`, 'm'));
  return m ? m[1].replace(/^["']|["']$/g, '') : '';
}
const SCHEMA = readEnvVar('DB_SCHEMA') || 'public';

/**
 * Runs `fn(client)` inside one transaction as the app's request role with `userId` signed in (row-level security
 * applies, as for the app's own requests), then rolls everything back. Returns fn's result, or { error }.
 */
async function asUser(userId, fn) {
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL || readEnvVar('DATABASE_URL') });
  await client.connect();
  try {
    await client.query('begin');
    await client.query("select set_config('role', $1, true), set_config('request.jwt.claims', $2, true), set_config('request.jwt.claim.sub', $3, true), set_config('request.jwt.claim.role', 'authenticated', true)",
      [readEnvVar('DB_USER_ROLE') || 'authenticated', JSON.stringify({ sub: userId, role: 'authenticated' }), userId]);
    await client.query(`set local search_path to ${SCHEMA}, public`);
    return await fn(client);
  } catch (e) {
    return { error: { code: e.code, message: e.message } };
  } finally {
    await client.query('rollback').catch(() => {});
    await client.end();
  }
}

async function main() {
  report.start('Setup');
  const { ids } = await seed({ quiet: true });
  for (const key of ['superadmin', 'pm', 'pm2', 'emp1', 'outsider']) S[key] = await signIn(env, PERSONAS[key].email);
  report.record('SETUP', true, 'seeded');

  // ------------------------------------------------------------------ the table
  report.start('Plans table (database rules)');
  let plan = null;
  await step('PLAN-table', async () => {
    const { data, error } = await admin.from('ai_project_plans').insert({
      project_id: IDS.website, created_by: ids.pm, status: 'ready', stage: 'test',
      inputs: { team_ids: [ids.emp1], deadline: isoDate(new Date(Date.now() + 30 * 864e5)) },
      source: { file_name: `spec-${RUN}.pdf`, pages: 3 }, tasks: [{ key: 't1', title: 'Login page' }],
    }).select('*').single();
    plan = data;
    if (plan) created.plans.push(plan.id);
    report.record('PLAN-table', !error && !!plan?.id && plan.status === 'ready' && Array.isArray(plan.tasks) && Array.isArray(plan.warnings),
      error ? error.message : 'a plan row is stored with its inputs, source, tasks (array) and warnings (array)');
  });
  if (!plan?.id) return;

  await step('PLAN-status-check', async () => {
    const { error } = await admin.from('ai_project_plans').update({ status: 'approved-by-ai' }).eq('id', plan.id);
    report.record('PLAN-status-check', !!error, error ? `refused: ${error.message.slice(0, 80)}` : 'an unknown status was accepted');
  });
  await step('PLAN-tasks-array', async () => {
    const { error } = await admin.from('ai_project_plans').update({ tasks: { not: 'a list' } }).eq('id', plan.id);
    report.record('PLAN-tasks-array', !!error, error ? 'tasks must be a JSON array' : 'a non-array draft was accepted');
  });
  await step('PLAN-updated-at', async () => {
    const before = plan.updated_at;
    await new Promise((r) => setTimeout(r, 20));
    const { data } = await admin.from('ai_project_plans').update({ stage: 'moved' }).eq('id', plan.id).select('updated_at').single();
    report.record('PLAN-updated-at', !!data && data.updated_at !== before, 'updated_at moves on every change (used to refuse saves from an out-of-date page)');
  });

  report.start('Who can see and change a plan');
  const sees = async (who) => asUser(ids[who], async (c) => (await c.query('select id from ai_project_plans where id = $1', [plan.id])).rowCount);
  await step('PLAN-owner-sees', async () => report.record('PLAN-owner-sees', (await sees('pm')) === 1, 'the owner sees their plan'));
  await step('PLAN-other-manager', async () => report.record('PLAN-other-manager', (await sees('pm2')) === 0, "another manager does not see it"));
  await step('PLAN-employee', async () => report.record('PLAN-employee', (await sees('emp1')) === 0, 'an employee does not see it (even one on the team)'));
  await step('PLAN-superadmin', async () => report.record('PLAN-superadmin', (await sees('superadmin')) === 1, 'a super admin sees it'));
  await step('PLAN-other-update', async () => {
    const n = await asUser(ids.pm2, async (c) => (await c.query("update ai_project_plans set stage = 'hacked' where id = $1", [plan.id])).rowCount);
    report.record('PLAN-other-update', n === 0, 'another manager cannot change it (0 rows)');
  });
  await step('PLAN-other-delete', async () => {
    const n = await asUser(ids.emp1, async (c) => (await c.query('delete from ai_project_plans where id = $1', [plan.id])).rowCount);
    report.record('PLAN-other-delete', n === 0, 'an employee cannot delete it (0 rows)');
  });
  await step('PLAN-owner-update', async () => {
    const n = await asUser(ids.pm, async (c) => (await c.query("update ai_project_plans set stage = 'edited' where id = $1", [plan.id])).rowCount);
    report.record('PLAN-owner-update', n === 1, 'the owner can change it');
  });
  await step('PLAN-insert-own', async () => {
    const r = await asUser(ids.pm, async (c) => (await c.query('insert into ai_project_plans (project_id, created_by) values ($1, $2) returning id', [IDS.website, ids.pm])).rowCount);
    report.record('PLAN-insert-own', r === 1, r?.error ? r.error.message : 'a manager can start a plan in their own name');
  });
  await step('PLAN-insert-other', async () => {
    const r = await asUser(ids.pm, async (c) => (await c.query('insert into ai_project_plans (project_id, created_by) values ($1, $2) returning id', [IDS.website, ids.pm2])).rowCount);
    report.record('PLAN-insert-other', !!r?.error && r.error.code === '42501', r?.error ? `refused (${r.error.code})` : "a plan was created in someone else's name");
  });

  report.start('AI usage');
  await step('USAGE-planner-kind', async () => {
    const r = await asUser(ids.pm, async (c) => (await c.query("insert into ai_usage (user_id, kind, provider, model, input_tokens, output_tokens) values ($1, 'planner', 'groq', 'test', 10, 5) returning id", [ids.pm])).rowCount);
    report.record('USAGE-planner-kind', r === 1, r?.error ? r.error.message : "planner calls can be counted in ai_usage (kind 'planner')");
  });
  await step('USAGE-unknown-kind', async () => {
    const r = await asUser(ids.pm, async (c) => (await c.query("insert into ai_usage (user_id, kind) values ($1, 'anything') returning id", [ids.pm])).rowCount);
    report.record('USAGE-unknown-kind', !!r?.error, r?.error ? 'other kinds are still refused' : 'an unknown kind was accepted');
  });

  // ------------------------------------------------------------------ task creation (shared createTask)
  report.start('Task creation through the shared createTask()');
  await step('TASK-create', async () => {
    const due = isoDate(new Date(Date.now() + 7 * 864e5));
    const r = await api('pm', 'POST', '/api/tasks', { name: `Planner foundation ${RUN}`, project_id: IDS.website, assignee_ids: [ids.emp1], priority: 'high', estimated_hours: 6, due_date: due });
    const t = r.body?.task;
    if (t?.id) created.tasks.push(t.id);
    report.record('TASK-create', r.status === 201 && r.body?.success === true && t?.id && r.body?.data?.id === t.id && t.assigned_to === ids.emp1
      && (t.assignees || []).map((a) => a.user_id).join() === ids.emp1 && t.priority === 'high' && Number(t.remaining_hours) === 6 && t.project?.id === IDS.website,
      `status ${r.status}; same { success, task, data } answer with assignees, project and remaining hours`);
    const { data: notes } = await admin.from('notifications').select('id').eq('user_id', ids.emp1).eq('type', 'task_assigned').ilike('message', `%Planner foundation ${RUN}%`);
    report.record('TASK-notified', (notes || []).length === 1, 'the assignee is notified once, as before');
  });
  report.status('TASK-employee-assigns-other', await api('emp1', 'POST', '/api/tasks', { name: `Not allowed ${RUN}`, project_id: IDS.website, assignee_ids: [ids.pm] }), 403, 'the assignment rules still apply');
  report.status('TASK-bad-dates', await api('pm', 'POST', '/api/tasks', { name: `Bad dates ${RUN}`, project_id: IDS.website, start_date: '2026-12-10', due_date: '2026-12-01' }), 400, 'and the validation');
  report.status('TASK-other-project', await api('outsider', 'POST', '/api/tasks', { name: `Outside ${RUN}`, project_id: IDS.website }), [403, 404], 'and project access');
}

async function cleanup() {
  if (created.plans.length) await admin.from('ai_project_plans').delete().in('id', created.plans);
  if (created.tasks.length) await admin.from('tasks').delete().in('id', created.tasks);
  await admin.from('tasks').delete().like('name', `%${RUN}`);
}

main()
  .catch((e) => report.error('UNCAUGHT', e))
  .finally(async () => { await cleanup().catch((e) => report.error('CLEANUP', e)); const failed = report.summary(); process.exit(failed ? 1 : 0); });
