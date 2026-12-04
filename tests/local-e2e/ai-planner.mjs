// AI Project Planner. Real users, real Next.js server (port 3100), real local database, a FAKE Groq server.
// Usage: start the app with GROQ_API_KEY=test GROQ_BASE_URL=http://127.0.0.1:56990/v1 AI_PLANNER_DAILY_LIMIT_USER=40
// AI_PLANNER_DAILY_LIMIT_ORG=500, then: node tests/local-e2e/ai-planner.mjs (after the seed).
// Phase 1 (foundations): the ai_project_plans table and its rules in the database (only the owner and super admins
// see or change a plan; nobody creates a plan in someone else's name; status values are checked; updated_at moves),
// the 'planner' kind in ai_usage, and task creation through the shared createTask() (lib/task-service.ts) answering
// exactly as POST /api/tasks did before.
// Phase 2 (document and requirements): upload checks (type, signature, size, pages, scanned, too much text), who may
// plan which project with which team, background generation with progress, long documents in parts, repair of an
// unusable AI answer, failure and Retry from the failed step, waiting for AI capacity, recovery of a run cut off by a
// restart, one plan at a time, daily limits, usage counting, and that no employee data is sent to the AI.
// Phase 3 (tasks, people, dates): the AI's task draft cleaned (limits, unknown values, missing and circular
// dependencies), a person suggested per task from skills, role and workload with the reason, a clear warning when
// skills are missing, dates in dependency order on working days, deadline overrun reported (dates not squeezed),
// the team's skill words (no names) in the prompt, and resuming at the task step without asking the AI again.
// Phase 4 (review page): editing a ready plan through the API (people, hours, dates, dependencies, adding and deleting
// tasks; the server's own fields cannot be overwritten; people outside the team, loops, bad dates, too many tasks and
// out-of-date pages refused), recalculating dates, warnings for missing dates and early starts, regenerating one task
// (note sent, no names; place, people and dates kept; busy AI explained), the planner's project and team lists, and the
// whole flow in a real browser: manager-only page, "Plan with AI" on the project, the form with skills and the
// missing-skills note, generating, editing, recalculating, regenerating, deleting, and the page at phone width.
// Phase 5 (approve & create): refused while dates are missing or a task starts early, for employees, other managers,
// out-of-date pages, people who can no longer be assigned or are inactive; created through the normal task code in
// several requests (AI_PLANNER_CREATE_BATCH) with the planned people, dates, hours, description and dependencies;
// one notice per person; never twice (second approval, two windows at once, a run cut off right after creating a
// task); a creation that stops part-way goes back to review with the created tasks kept and read-only, then finishes;
// discarding; and approving in the browser, after which the employee sees the task in My Tasks.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import pg from 'pg';
import { createRequire } from 'node:module';
import { loadEnv, adminClient, signIn, call, payload, Report, isoDate, chromePath, ROOT } from './lib.mjs';
import { seed, IDS, PERSONAS } from './seed.mjs';
import { makePdf, specPdf } from './pdf-fixture.mjs';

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

// ---------------------------------------------------------------- a fake Groq (OpenAI-compatible) server
// mode: ok | repair-once | garbage | busy (two 429s, then ok) | slow (answers after 4 s) | empty
let mode = 'ok';
let tmode = 'ok'; // the task-drafting call: ok | garbage
let rmode = 'ok'; // regenerating one task: ok | busy
let busyLeft = 0;
const FAKE_TASKS = [
  { key: 't1', module: 'Area 1', title: 'Build the item form', description: 'Create the form to add and edit items.', category: 'frontend', required_skills: ['React'], priority: 'urgent', estimated_hours: 12, depends_on: [], acceptance_criteria: ['An item can be saved'], deliverable: 'Item form' },
  { key: 't2', module: 'Area 1', title: 'Create the items table', description: 'Add the table that stores items.', category: 'database', required_skills: ['PostgreSQL'], priority: 'urgent', estimated_hours: 6, depends_on: [], acceptance_criteria: ['Items are stored'], deliverable: 'Migration' },
  { key: 't3', module: 'Area 1', title: 'Build the item API', description: 'Endpoints to list and save items.', category: 'backend', required_skills: ['Node.js'], priority: 'critical', estimated_hours: 500, depends_on: ['t2', 'zz'], acceptance_criteria: ['List and save work'], deliverable: 'API' },
  { key: 't4', module: 'Area 1', title: 'Prototype the item importer', description: 'A prototype importer for item files.', category: 'other', required_skills: ['Rust'], priority: 'medium', estimated_hours: 'about 5', depends_on: [], acceptance_criteria: ['Screens approved'], deliverable: 'Designs' },
  { key: 't5', module: 'Area 1', title: 'Test the item flows', description: 'Test adding and editing items.', category: 'qa', required_skills: ['Testing'], priority: 'medium', estimated_hours: 4, depends_on: ['t1', 't3', 't6'], acceptance_criteria: ['Tests pass'], deliverable: 'Test report' },
  { key: 't6', module: 'Area 1', title: 'Write the user guide', description: 'A short guide for item pages.', category: 'documentation', required_skills: [], priority: 'low', estimated_hours: 4, depends_on: ['t5'], acceptance_criteria: ['Guide published'], deliverable: 'Guide' },
];
const seen = [];
const fake = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => { raw += c; });
  req.on('end', () => {
    const body = JSON.parse(raw || '{}');
    const msgs = body.messages || [];
    const system = msgs[0]?.content || '';
    const last = [...msgs].reverse().find((m) => m.role === 'user')?.content || '';
    seen.push({ at: Date.now(), mode, system, user: last, all: JSON.stringify(msgs), json: body.response_format?.type });
    const reply = (content, status = 200, headers = {}) => {
      res.writeHead(status, { 'content-type': 'application/json', ...headers });
      res.end(JSON.stringify(status === 200 ? { choices: [{ message: { role: 'assistant', content } }], usage: { prompt_tokens: 1200, completion_tokens: 300 } } : { error: { message: 'rate limited' } }));
    };
    if (/rewrite one task of a software project plan/.test(system)) {
      if (rmode === 'busy') return reply(null, 429, { 'retry-after': '1' });
      return reply(JSON.stringify({ task: { title: 'Build the item form with validation', description: 'Create the item form and check every field before saving.', category: 'frontend', required_skills: ['React', 'TypeScript'], priority: 'high', estimated_hours: 10, acceptance_criteria: ['Invalid fields show a message', 'An item can be saved'], deliverable: 'Item form with validation' } }));
    }
    if (/turn a software project's requirements into/.test(system)) {
      if (tmode === 'garbage') return reply('No tasks today.');
      return reply(JSON.stringify({ tasks: FAKE_TASKS }));
    }
    if (!/list what it asks for/.test(system)) return reply('{}');
    const part = Number((last.match(/Section (\d+) of/) || [])[1] || 1);
    const good = JSON.stringify({
      objectives: [`Objective of part ${part}`],
      modules: [{ name: `Area ${part}`, summary: `Customer area ${part}`, features: ['Manage items', 'Item forms'] }],
      frontend: [`Item forms for area ${part}`], backend: ['Item API'], database: ['Items table'], integrations: [],
      testing: ['Form tests'], deliverables: [`Working area ${part}`], dependencies: [], unclear: [`Item limits of area ${part}`],
    });
    const isRepair = /could not be used/.test(last);
    if (mode === 'garbage') return reply('Sorry, I cannot help with that.');
    if (mode === 'repair-once' && !isRepair) return reply('Here is the list: modules are Area 1');
    if (mode === 'busy' && busyLeft > 0) { busyLeft -= 1; return reply(null, 429, { 'retry-after': '1' }); }
    if (mode === 'empty') return reply(JSON.stringify({ objectives: [], modules: [], frontend: [], backend: [], database: [], integrations: [], testing: [], deliverables: [], dependencies: [], unclear: [] }));
    if (mode === 'slow') return setTimeout(() => reply(good), 4000);
    return reply(good);
  });
});
const plannerCalls = (since) => seen.filter((s) => s.at >= since && /list what it asks for/.test(s.system)).length;
const taskCalls = (since) => seen.filter((s) => s.at >= since && /turn a software project's requirements into/.test(s.system)).length;
const isWeekend = (d) => [0, 6].includes(new Date(`${d}T00:00:00Z`).getUTCDay());

/** Uploads a plan as `who` (multipart, like the browser). fields override the defaults. */
async function upload(who, file, fields = {}) {
  const form = new FormData();
  if (file) form.append('file', new Blob([file.data], { type: file.type || 'application/pdf' }), file.name);
  const values = { project_id: IDS.website, team_ids: JSON.stringify([S.ids.emp1, S.ids.emp2]), start_date: isoDate(), deadline: isoDate(new Date(Date.now() + 45 * 864e5)), notes: 'Phase one only', ...fields };
  for (const [k, v] of Object.entries(values)) if (v !== undefined) form.append(k, v);
  const res = await fetch(`${env.appUrl}/api/ai/planner/plans`, { method: 'POST', headers: who ? { cookie: S[who].cookie } : {}, body: form });
  let json = null; try { json = await res.json(); } catch { /* empty */ }
  const plan = json?.data;
  if (plan?.id) created.plans.push(plan.id);
  return { status: res.status, body: json, plan };
}

/** Polls the plan (as pm) until it leaves "generating" or the time runs out. */
async function settled(planId, who = 'pm', ms = 45000) {
  const until = Date.now() + ms;
  let last = null;
  while (Date.now() < until) {
    const r = await api(who, 'GET', `/api/ai/planner/plans/${planId}`);
    last = payload(r);
    if (last && last.status !== 'generating') return last;
    await new Promise((res) => setTimeout(res, 700));
  }
  return last;
}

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
  await new Promise((r) => fake.listen(56990, '127.0.0.1', r));
  report.start('Setup');
  const { ids } = await seed({ quiet: true });
  S.ids = ids;
  for (const key of ['superadmin', 'pm', 'pm2', 'emp1', 'outsider', 'client']) S[key] = await signIn(env, PERSONAS[key].email);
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

  await phase2(ids);
}

// ==================================================================== Phase 2: document and requirements
async function phase2(ids) {
  const spec = (pages = 2, name = `spec-${RUN}.pdf`) => ({ name, data: specPdf(`Shop requirements ${RUN}`, pages) });
  // emp1 lists skills; emp2 lists none (the planner must say so)
  const { data: before } = await admin.from('user_profiles').select('id, skills').in('id', [ids.emp1, ids.emp2]);
  S.skillsBefore = before || [];
  await admin.from('user_profiles').update({ skills: ['React', 'TypeScript', 'Node.js'] }).eq('id', ids.emp1);
  await admin.from('user_profiles').update({ skills: [] }).eq('id', ids.emp2);

  report.start('Who may plan');
  report.status('P2-employee', await upload('emp1', spec()), 403, 'an employee cannot start a plan');
  report.status('P2-client', await upload('client', spec()), 403, 'a client cannot');
  report.status('P2-signed-out', await upload(null, spec()), 401, 'nor anyone signed out');
  report.status('P2-other-project', await upload('pm2', spec()), [403, 404], 'a manager cannot plan a project they do not manage');
  report.status('P2-team-above', await upload('pm', spec(), { team_ids: JSON.stringify([ids.emp1, ids.superadmin]) }), 400, 'nor put someone above them in the team');
  report.status('P2-team-outsider', await upload('pm', spec(), { team_ids: JSON.stringify([ids.outsider]) }), 400, 'nor someone not on the project team');
  report.status('P2-team-none', await upload('pm', spec(), { team_ids: '[]' }), 400, 'a team is required');
  report.status('P2-bad-dates', await upload('pm', spec(), { start_date: '2026-12-20', deadline: '2026-12-10' }), 400, 'the deadline must be after the start');

  report.start('Upload checks');
  report.status('P2-not-pdf', await upload('pm', { name: `notes-${RUN}.pdf`, data: Buffer.from('just some text, not a PDF at all') }), 415, 'a renamed text file is refused (PDF signature checked)');
  report.status('P2-docx', await upload('pm', { name: `spec-${RUN}.docx`, data: Buffer.from('PK fake docx') }), 415, 'only PDF is accepted');
  report.status('P2-empty', await upload('pm', { name: `empty-${RUN}.pdf`, data: Buffer.alloc(0) }), 400, 'an empty file is refused');
  report.status('P2-too-large', await upload('pm', { name: `big-${RUN}.pdf`, data: Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.alloc(5 * 1024 * 1024, 32)]) }), 413, 'over 4 MB is refused');
  report.status('P2-scanned', await upload('pm', { name: `scan-${RUN}.pdf`, data: makePdf([[], [], []]) }), 422, 'a PDF without text (scanned) is explained');
  report.status('P2-too-many-pages', await upload('pm', { name: `long-${RUN}.pdf`, data: makePdf(Array.from({ length: 61 }, (_, i) => [`Page ${i + 1} requirement`])) }), 413, 'over 60 pages is refused');
  report.status('P2-too-much-text', await upload('pm', spec(25, `huge-${RUN}.pdf`)), 413, 'over 60,000 characters of text is refused');

  report.start('Generating: requirements in the background');
  const usageBefore = (await admin.from('ai_usage').select('id', { count: 'exact', head: true }).eq('user_id', ids.pm).eq('kind', 'planner')).count || 0;
  let since = Date.now();
  mode = 'ok';
  const first = await upload('pm', spec(2));
  report.record('P2-started', first.status === 202 && first.plan?.status === 'generating' && first.plan?.project?.id === IDS.website, `status ${first.status}, ${first.plan?.status}`);
  if (!first.plan?.id) return;
  const done = await settled(first.plan.id);
  report.record('P2-ready', done?.status === 'ready' && (done.requirements?.modules || []).some((m) => m.name === 'Area 1'), `${done?.status}: ${done?.stage}; modules ${(done?.requirements?.modules || []).map((m) => m.name).join(', ')}`);
  report.record('P2-source', done?.source?.pages === 2 && done?.source?.file_name === `spec-${RUN}.pdf` && done?.progress?.total === 1, `pages ${done?.source?.pages}, parts ${done?.progress?.total}`);
  report.record('P2-unclear-kept', (done?.requirements?.unclear || []).length > 0, 'unclear points are kept for the manager');
  report.record('P2-json-mode', seen.filter((s) => s.at >= since).every((s) => s.json === 'json_object'), 'JSON-only replies requested');
  await step('P2-text-removed', async () => {
    const { data } = await admin.from('ai_project_plans').select('analysis, source').eq('id', first.plan.id).single();
    const stored = JSON.stringify(data || {});
    report.record('P2-text-removed', !stored.includes('The system shall') && !!data?.source?.sha256, 'the document text is removed once the requirements are found; its fingerprint is kept');
  });
  await step('P2-usage', async () => {
    const after = (await admin.from('ai_usage').select('id', { count: 'exact', head: true }).eq('user_id', ids.pm).eq('kind', 'planner')).count || 0;
    report.record('P2-usage', after - usageBefore === plannerCalls(since) + taskCalls(since), `${after - usageBefore} planner call(s) counted in ai_usage`);
  });
  await step('P2-no-people-data', async () => {
    const sent = seen.map((s) => s.all).join('\n');
    const leaks = Object.values(PERSONAS).flatMap((p) => [p.name, p.email]).filter((v) => sent.includes(v));
    report.record('P2-no-people-data', leaks.length === 0 && !sent.includes(ids.emp1), leaks.length ? `sent: ${leaks.join(', ')}` : 'no names, emails or ids of people were sent to the AI');
  });

  report.start('Who may open a plan');
  report.status('P2-owner-opens', await api('pm', 'GET', `/api/ai/planner/plans/${first.plan.id}`), 200);
  report.status('P2-other-manager', await api('pm2', 'GET', `/api/ai/planner/plans/${first.plan.id}`), 404, "another manager gets 'not found'");
  report.status('P2-employee-opens', await api('emp1', 'GET', `/api/ai/planner/plans/${first.plan.id}`), 403, 'an employee cannot use the planner');
  report.status('P2-superadmin-opens', await api('superadmin', 'GET', `/api/ai/planner/plans/${first.plan.id}`), 200);
  await step('P2-list', async () => {
    const mine = payload(await api('pm', 'GET', `/api/ai/planner/plans?project_id=${IDS.website}`)) || [];
    const theirs = payload(await api('pm2', 'GET', '/api/ai/planner/plans')) || [];
    report.record('P2-list', mine.some((p) => p.id === first.plan.id) && !theirs.some((p) => p.id === first.plan.id) && !JSON.stringify(mine).includes('The system shall'),
      `own list has the plan (${mine.length}); another manager's list does not; no document text in lists`);
  });
  report.status('P2-retry-not-failed', await api('pm', 'POST', `/api/ai/planner/plans/${first.plan.id}/retry`), 409, 'only a failed plan can be retried');

  await phase3(ids, done, spec);
  await phase4(ids, first.plan.id, spec);
  await phase5(ids, first.plan.id);
  await phase4Browser(ids);

  report.start('Long documents, repair, failure, capacity');
  since = Date.now(); mode = 'ok';
  const long = await upload('pm', spec(6, `long-${RUN}.pdf`));
  const longDone = long.plan?.id ? await settled(long.plan.id) : null;
  report.record('P2-parts', longDone?.status === 'ready' && longDone?.progress?.total >= 2 && plannerCalls(since) === longDone.progress.total && (longDone.requirements?.modules || []).length >= 2,
    `${longDone?.progress?.total} parts, ${plannerCalls(since)} calls, modules merged: ${(longDone?.requirements?.modules || []).map((m) => m.name).join(', ')}`);

  since = Date.now(); mode = 'repair-once';
  const rep = await upload('pm', spec(2, `repair-${RUN}.pdf`));
  const repDone = rep.plan?.id ? await settled(rep.plan.id) : null;
  report.record('P2-repair', repDone?.status === 'ready' && plannerCalls(since) === 2, `an unusable answer is repaired once (${plannerCalls(since)} calls): ${repDone?.status}`);

  since = Date.now(); mode = 'garbage';
  const bad = await upload('pm', spec(2, `garbage-${RUN}.pdf`));
  const badDone = bad.plan?.id ? await settled(bad.plan.id) : null;
  report.record('P2-failed', badDone?.status === 'failed' && /could not be used/i.test(badDone?.error || ''), `${badDone?.status}: ${badDone?.error}`);
  await step('P2-text-kept-for-retry', async () => {
    const { data } = await admin.from('ai_project_plans').select('analysis').eq('id', bad.plan.id).single();
    report.record('P2-text-kept-for-retry', JSON.stringify(data?.analysis || {}).includes('The system shall'), 'after a failure the text is kept so Retry can continue');
  });
  report.status('P2-retry-other', await api('pm2', 'POST', `/api/ai/planner/plans/${bad.plan?.id}/retry`), 404, "another manager cannot retry it");
  since = Date.now(); mode = 'ok';
  const retried = await api('pm', 'POST', `/api/ai/planner/plans/${bad.plan?.id}/retry`);
  const retryDone = bad.plan?.id ? await settled(bad.plan.id) : null;
  report.record('P2-retry', retried.status === 202 && retryDone?.status === 'ready' && !retryDone?.error && plannerCalls(since) === 1, `retry ${retried.status} -> ${retryDone?.status} with ${plannerCalls(since)} call(s)`);

  since = Date.now(); mode = 'busy'; busyLeft = 2;
  const busy = await upload('pm', spec(2, `busy-${RUN}.pdf`));
  const busyDone = busy.plan?.id ? await settled(busy.plan.id) : null;
  report.record('P2-capacity', busyDone?.status === 'ready' && plannerCalls(since) === 3, `after two "rate limited" answers it waits and continues (${plannerCalls(since)} calls): ${busyDone?.status}`);

  since = Date.now(); mode = 'empty';
  const empty = await upload('pm', spec(2, `empty-${RUN}.pdf`));
  const emptyDone = empty.plan?.id ? await settled(empty.plan.id) : null;
  report.record('P2-nothing-found', emptyDone?.status === 'failed' && /No project requirements/.test(emptyDone?.error || ''), `${emptyDone?.status}: ${emptyDone?.error}`);

  report.start('One at a time, restarts and limits');
  mode = 'slow';
  const slow = await upload('pm', spec(2, `slow-${RUN}.pdf`));
  report.status('P2-one-at-a-time', await upload('pm', spec(2, `second-${RUN}.pdf`)), 409, 'a second plan waits until the first is generated');
  const slowDone = slow.plan?.id ? await settled(slow.plan.id) : null;
  report.record('P2-slow-done', slowDone?.status === 'ready', `the first one finishes: ${slowDone?.status}`);
  mode = 'ok';

  await step('P2-restart-resume', async () => {
    // A run cut off by a restart: still "generating", text saved, no progress for 10 minutes, not running anywhere
    const old = new Date(Date.now() - 10 * 60 * 1000).toISOString();
    const { data: cut } = await admin.from('ai_project_plans').insert({
      project_id: IDS.website, created_by: ids.pm, status: 'generating', stage: 'Finding requirements', updated_at: old, created_at: old,
      inputs: { team_ids: [ids.emp1], start_date: isoDate(), deadline: isoDate(new Date(Date.now() + 30 * 864e5)) },
      source: { file_name: `cut-${RUN}.pdf`, pages: 1 }, analysis: { sections: [{ text: 'R1 The system shall let users sign in with email.' }] },
    }).select('id').single();
    created.plans.push(cut.id);
    const done2 = await settled(cut.id);
    report.record('P2-restart-resume', done2?.status === 'ready', `a plan cut off by a restart is resumed when opened: ${done2?.status}`);
  });
  await step('P2-fresh-not-resumed', async () => {
    const { data: fresh } = await admin.from('ai_project_plans').insert({
      project_id: IDS.website, created_by: ids.pm2, status: 'generating', stage: `fresh-${RUN}`,
      analysis: { sections: [{ text: 'R1 The system shall show a list.' }] }, source: { file_name: `fresh-${RUN}.pdf` },
    }).select('id').single();
    created.plans.push(fresh.id);
    const r = payload(await api('superadmin', 'GET', `/api/ai/planner/plans/${fresh.id}`));
    report.record('P2-fresh-not-resumed', r?.status === 'generating' && r?.stage === `fresh-${RUN}`, 'a plan that saved progress recently is left alone');
    await admin.from('ai_project_plans').delete().eq('id', fresh.id);
  });
  await step('P2-daily-limit', async () => {
    const rows = Array.from({ length: 40 }, () => ({ project_id: IDS.website, created_by: ids.pm2, status: 'discarded', source: { file_name: `limit-${RUN}.pdf` } }));
    const { data } = await admin.from('ai_project_plans').insert(rows).select('id');
    for (const r of data || []) created.plans.push(r.id);
    const r = await upload('pm2', spec());
    report.record('P2-daily-limit', r.status === 429 && /daily limit/i.test(r.body?.error || ''), `${r.status}: ${r.body?.error}`);
  });
}

// ==================================================================== Phase 3: tasks, people and dates
async function phase3(ids, plan, spec) {
  report.start('Draft tasks, suggested people and dates');
  const tasks = plan?.tasks || [];
  const t = (key) => tasks.find((x) => x.key === key) || {};
  const due = (key) => t(key).due_date || '';
  const start = plan?.inputs?.start_date;
  report.record('P3-tasks', plan?.status === 'ready' && tasks.length === 6 && tasks.every((x) => x.title && x.assignee_ids?.length === 1 && x.suggested?.reason && x.created_task_id === null),
    `${tasks.length} tasks, each with one suggested person and the reason`);
  report.record('P3-skill-match', t('t1').assignee_ids?.[0] === ids.emp1 && t('t1').suggested?.match === 'skills' && /React/.test(t('t1').suggested?.reason || ''),
    `React task -> ${t('t1').assignee_ids?.[0] === ids.emp1 ? 'Arjun (lists React)' : t('t1').assignee_ids?.[0]}: "${t('t1').suggested?.reason}"`);
  report.record('P3-workload-flag', t('t4').suggested?.match === 'workload' && /chosen by workload/.test(t('t4').suggested?.reason || ''),
    `nobody lists Rust: "${t('t4').suggested?.reason}"`);
  const warn = (code) => (plan?.warnings || []).find((w) => w.code === code);
  report.record('P3-skills-warning', !!warn('skills_missing') && warn('skills_missing').message.includes(PERSONAS.emp2.name) && (warn('skills_missing').user_ids || []).includes(ids.emp2),
    warn('skills_missing')?.message || 'no warning about missing skills');
  report.record('P3-workload-warning', !!warn('no_skill_match') && (warn('no_skill_match').task_keys || []).includes('t4'), warn('no_skill_match')?.message || 'missing');
  report.record('P3-cleaned', t('t3').estimated_hours === 80 && t('t3').priority === 'urgent' && t('t4').estimated_hours === 5 && t('t5').category === 'testing',
    `500 h -> ${t('t3').estimated_hours}; "critical" -> ${t('t3').priority}; "about 5" -> ${t('t4').estimated_hours}; "qa" -> ${t('t5').category}`);
  report.record('P3-dependencies', JSON.stringify(t('t3').depends_on) === '["t2"]' && !!warn('unknown_dependencies') && !!warn('cycles_removed'),
    `t3 depends on ${JSON.stringify(t('t3').depends_on)}; missing dependency and the t5/t6 loop removed and reported`);
  const order = tasks.every((x) => (x.depends_on || []).every((d) => x.start_date > due(d)));
  report.record('P3-dates', order && tasks.every((x) => x.start_date >= start && x.due_date >= x.start_date && !isWeekend(x.start_date) && !isWeekend(x.due_date)),
    'every task starts after what it depends on, on working days, from the start date');
  report.record('P3-fits-deadline', !warn('deadline_overrun') && tasks.every((x) => x.due_date <= plan.inputs.deadline), 'the plan fits the 45-day deadline');
  await step('P3-prompt', async () => {
    const prompt = seen.filter((s) => /turn a software project's requirements into/.test(s.system)).pop()?.user || '';
    report.record('P3-prompt', /Team skill words: .*React/.test(prompt) && /max_tasks/.test(prompt) && /working_days_until_deadline/.test(prompt) && !prompt.includes(PERSONAS.emp1.name),
      'the task prompt has the team\'s skill words and the working days, and no names');
  });
  report.record('P3-snapshot', (plan?.inputs?.team || []).some((m) => m.id === ids.emp1 && m.skills.includes('React') && typeof m.open_hours === 'number' && m.available_hours > 0),
    'the team (skills, roles, open work, weekly hours) is kept on the plan');

  report.start('Deadline, resuming and retrying the task step');
  let since = Date.now(); mode = 'ok'; tmode = 'ok';
  const short = await upload('pm', spec(2, `short-${RUN}.pdf`), { deadline: isoDate(new Date(Date.now() + 3 * 864e5)) });
  const shortDone = short.plan?.id ? await settled(short.plan.id) : null;
  const over = (shortDone?.warnings || []).find((w) => w.code === 'deadline_overrun');
  report.record('P3-overrun', shortDone?.status === 'ready' && !!over && (shortDone.tasks || []).some((x) => x.due_date > shortDone.inputs.deadline),
    over ? over.message : `no overrun warning (${shortDone?.status})`);

  since = Date.now(); tmode = 'garbage';
  const fail = await upload('pm', spec(2, `tasks-fail-${RUN}.pdf`));
  const failDone = fail.plan?.id ? await settled(fail.plan.id) : null;
  report.record('P3-task-step-failed', failDone?.status === 'failed' && !!failDone?.requirements && plannerCalls(since) === 1 && taskCalls(since) === 2,
    `${failDone?.status}: ${failDone?.error} (requirements kept; ${taskCalls(since)} task calls)`);
  since = Date.now(); tmode = 'ok';
  const retried = await api('pm', 'POST', `/api/ai/planner/plans/${fail.plan?.id}/retry`);
  const retryDone = fail.plan?.id ? await settled(fail.plan.id) : null;
  report.record('P3-task-step-retry', retried.status === 202 && retryDone?.status === 'ready' && (retryDone.tasks || []).length === 6 && plannerCalls(since) === 0 && taskCalls(since) === 1,
    `retry continues at the task step: ${plannerCalls(since)} requirement call(s), ${taskCalls(since)} task call(s), ${retryDone?.status}`);

  await step('P3-resume-draft', async () => {
    // Cut off after the AI drafted the tasks (draft saved): the resumed run must not ask the AI again
    const old = new Date(Date.now() - 10 * 60 * 1000).toISOString();
    const draft = { proposed: 2, tasks: [
      { key: 'a', module: 'M', title: 'Build sign-in', description: '', category: 'frontend', required_skills: ['React'], priority: 'high', estimated_hours: 8, depends_on: [], acceptance_criteria: [], deliverable: '' },
      { key: 'b', module: 'M', title: 'Test sign-in', description: '', category: 'testing', required_skills: [], priority: 'medium', estimated_hours: 4, depends_on: ['a'], acceptance_criteria: [], deliverable: '' },
    ] };
    const { data: cut } = await admin.from('ai_project_plans').insert({
      project_id: IDS.website, created_by: ids.pm, status: 'generating', stage: 'Suggesting people and dates', updated_at: old, created_at: old,
      inputs: { team_ids: [ids.emp1, ids.emp2], start_date: isoDate(), deadline: isoDate(new Date(Date.now() + 30 * 864e5)) },
      source: { file_name: `drafted-${RUN}.pdf` }, analysis: { requirements: { objectives: ['Sign in'], modules: [{ name: 'M', summary: '', features: ['Sign in'] }], frontend: [], backend: [], database: [], integrations: [], testing: [], deliverables: [], dependencies: [], unclear: [] }, sections: 1, draft },
    }).select('id').single();
    created.plans.push(cut.id);
    const before = seen.length;
    const r = await settled(cut.id);
    report.record('P3-resume-draft', r?.status === 'ready' && (r.tasks || []).length === 2 && seen.length === before && r.tasks.find((x) => x.key === 'a')?.assignee_ids?.[0] === ids.emp1,
      `resumed at the people-and-dates step without an AI call (${seen.length - before} calls): ${r?.status}`);
  });
}

// ==================================================================== Phase 4: editing (API)
const EDIT_FIELDS = ['key', 'module', 'title', 'description', 'category', 'required_skills', 'priority', 'estimated_hours', 'depends_on', 'acceptance_criteria', 'deliverable', 'assignee_ids', 'start_date', 'due_date'];
const pick = (t) => Object.fromEntries(EDIT_FIELDS.map((k) => [k, t[k]]));
const until = async (fn, ms = 20000) => { const end = Date.now() + ms; while (Date.now() < end) { const v = await fn(); if (v) return v; await new Promise((r) => setTimeout(r, 400)); } return null; };

async function phase4(ids, planId, spec) {
  report.start('Editing a plan (API)');
  const url = `/api/ai/planner/plans/${planId}`;
  const get = async (who = 'pm') => payload(await api(who, 'GET', url));
  const patch = (who, body) => api(who, 'PATCH', url, body);
  let plan = await get();
  if (!plan?.tasks?.length) { report.record('P4-setup', false, 'no ready plan to edit'); return; }
  const by = (p, key) => (p?.tasks || []).find((t) => t.key === key) || {};
  report.record('P4-team-in-view', (plan.team || []).length === 2 && plan.team.some((m) => m.id === ids.emp2 && m.skills.length === 0), 'the plan view has its team, with skills (or none)');

  const body1 = plan.tasks.map(pick);
  const t1 = body1.find((t) => t.key === 't1'); t1.title = `Item form ${RUN}`; t1.created_task_id = '00000000-0000-4000-8000-000000000001'; t1.suggested = { user_id: ids.emp2, match: 'skills', reason: 'forged' };
  body1.find((t) => t.key === 't4').assignee_ids = [ids.emp2];
  body1.find((t) => t.key === 't2').estimated_hours = 10;
  const r1 = await patch('pm', { tasks: body1, updated_at: plan.updated_at });
  const p1 = payload(r1);
  report.record('P4-edit', r1.status === 200 && by(p1, 't1').title === `Item form ${RUN}` && JSON.stringify(by(p1, 't4').assignee_ids) === JSON.stringify([ids.emp2]) && by(p1, 't2').estimated_hours === 10,
    `status ${r1.status}: title, person and hours saved`);
  report.record('P4-server-fields', by(p1, 't1').created_task_id === null && by(p1, 't1').suggested?.user_id === by(plan, 't1').suggested?.user_id && by(p1, 't1').suggested?.reason !== 'forged',
    'the created-task id and the suggestion cannot be set from the browser');
  report.record('P4-persisted', by(await get(), 't1').title === `Item form ${RUN}`, 'the edit is stored');
  report.status('P4-stale', await patch('pm', { tasks: body1, updated_at: plan.updated_at }), 409, 'a save from an out-of-date page is refused');
  plan = p1 || plan;
  report.status('P4-other-manager', await patch('pm2', { tasks: plan.tasks.map(pick), updated_at: plan.updated_at }), 404, "another manager cannot edit it");
  report.status('P4-employee', await patch('emp1', { tasks: plan.tasks.map(pick), updated_at: plan.updated_at }), 403, 'an employee cannot');

  const bad = (fn) => { const b = plan.tasks.map(pick); fn(b); return patch('pm', { tasks: b, updated_at: plan.updated_at }); };
  const k = (b, key) => b.find((t) => t.key === key);
  report.status('P4-outsider', await bad((b) => { k(b, 't1').assignee_ids = [ids.outsider]; }), 400, 'someone outside the plan team is refused');
  report.status('P4-above', await bad((b) => { k(b, 't1').assignee_ids = [ids.superadmin]; }), 400, 'someone above the manager is refused');
  const loop = await bad((b) => { k(b, 't2').depends_on = ['t3']; });
  report.record('P4-loop', loop.status === 400 && /circle/.test(loop.body?.error || ''), `${loop.status}: ${loop.body?.error}`);
  report.status('P4-before-start', await bad((b) => { k(b, 't1').start_date = '2020-01-01'; k(b, 't1').due_date = '2020-01-02'; }), 400, 'dates before the plan starts are refused');
  report.status('P4-due-before-start', await bad((b) => { k(b, 't1').start_date = '2027-01-10'; k(b, 't1').due_date = '2027-01-05'; }), 400, 'a due date before the start is refused');
  report.status('P4-no-title', await bad((b) => { k(b, 't1').title = '   '; }), 400, 'a task needs a title');
  report.status('P4-hours', await bad((b) => { k(b, 't1').estimated_hours = 300; }), 400, 'more than 80 hours is refused');
  report.status('P4-too-many', await bad((b) => { for (let i = 0; i < 41; i++) b.push({ ...k(b, 't1'), key: `x${i}`, depends_on: [] }); }), 400, 'more than 40 tasks is refused');
  report.record('P4-unchanged', (await get())?.updated_at === plan.updated_at, 'refused edits change nothing');

  const b5 = plan.tasks.map(pick).filter((t) => t.key !== 't6');
  b5.push({ key: 'n1', module: 'Added by you', title: `Manual task ${RUN}`, description: '', category: 'other', required_skills: [], priority: 'medium', estimated_hours: 3, depends_on: ['t1'], acceptance_criteria: [], deliverable: '', assignee_ids: [], start_date: null, due_date: null });
  const r5 = await patch('pm', { tasks: b5, updated_at: plan.updated_at });
  const p5 = payload(r5);
  const codes = (p) => (p?.warnings || []).map((w) => w.code);
  report.record('P4-delete-add', r5.status === 200 && !by(p5, 't6').key && !(by(p5, 't5').depends_on || []).includes('t6') && by(p5, 'n1').suggested?.reason === 'Added by hand'
    && codes(p5).includes('undated') && codes(p5).includes('unassigned'), `deleted t6 (dependency on it dropped), added n1; warnings ${codes(p5).join(', ')}`);
  plan = p5 || plan;

  const b6 = plan.tasks.map(pick); k(b6, 'n1').assignee_ids = [ids.emp1];
  const r6 = await patch('pm', { tasks: b6, updated_at: plan.updated_at, recalculate: true });
  const p6 = payload(r6);
  const ordered = (p6?.tasks || []).every((t) => (t.depends_on || []).every((d) => t.start_date > by(p6, d).due_date));
  report.record('P4-recalculate', r6.status === 200 && !!by(p6, 'n1').start_date && !codes(p6).includes('undated') && !codes(p6).includes('dependency_dates') && ordered,
    `dates set again (n1 ${by(p6, 'n1').start_date} - ${by(p6, 'n1').due_date}), dependencies respected`);
  plan = p6 || plan;

  const b7 = plan.tasks.map(pick); k(b7, 't3').start_date = by(plan, 't2').start_date;
  if (k(b7, 't3').due_date < k(b7, 't3').start_date) k(b7, 't3').due_date = k(b7, 't3').start_date;
  const p7 = payload(await patch('pm', { tasks: b7, updated_at: plan.updated_at }));
  const early = (p7?.warnings || []).find((w) => w.code === 'dependency_dates');
  report.record('P4-early-start', !!early && (early.task_keys || []).includes('t3'), early?.message || 'no warning about starting early');
  plan = p7 || plan;

  report.start('Regenerating one task');
  const before = by(plan, 't1');
  const usage0 = (await admin.from('ai_usage').select('id', { count: 'exact', head: true }).eq('user_id', ids.pm).eq('kind', 'planner')).count || 0;
  let since = Date.now(); rmode = 'ok';
  const rg = await api('pm', 'POST', `${url}/tasks/t1/regenerate`, { note: 'Add validation to the form', updated_at: plan.updated_at });
  const pr = payload(rg);
  const after = by(pr, 't1');
  report.record('P4-regenerate', rg.status === 200 && after.title === 'Build the item form with validation' && after.estimated_hours === 10 && after.acceptance_criteria?.length === 2
    && JSON.stringify(after.assignee_ids) === JSON.stringify(before.assignee_ids) && after.start_date === before.start_date && JSON.stringify(after.depends_on) === JSON.stringify(before.depends_on) && pr.tasks.length === plan.tasks.length,
    `status ${rg.status}: "${after.title}"; people, dates and dependencies kept`);
  await step('P4-regenerate-prompt', async () => {
    const req = seen.filter((x) => x.at >= since && /rewrite one task/.test(x.system)).pop();
    const leaks = Object.values(PERSONAS).flatMap((p) => [p.name, p.email]).filter((v) => (req?.all || '').includes(v));
    report.record('P4-regenerate-prompt', !!req && req.user.includes('Add validation to the form') && !leaks.length && !(req.all || '').includes(ids.emp1), 'the note is sent; no names, emails or ids');
    const usage1 = (await admin.from('ai_usage').select('id', { count: 'exact', head: true }).eq('user_id', ids.pm).eq('kind', 'planner')).count || 0;
    report.record('P4-regenerate-usage', usage1 - usage0 === 1, `${usage1 - usage0} call counted`);
  });
  plan = pr || plan;
  report.status('P4-regenerate-stale', await api('pm', 'POST', `${url}/tasks/t1/regenerate`, { updated_at: before ? '2020-01-01T00:00:00+00:00' : '' }), 409, 'an out-of-date page cannot regenerate');
  report.status('P4-regenerate-other', await api('pm2', 'POST', `${url}/tasks/t1/regenerate`, { updated_at: plan.updated_at }), 404, "another manager cannot");
  report.status('P4-regenerate-unknown', await api('pm', 'POST', `${url}/tasks/zz/regenerate`, { updated_at: plan.updated_at }), 404, 'an unknown task is refused');
  rmode = 'busy';
  const busy = await api('pm', 'POST', `${url}/tasks/t2/regenerate`, { updated_at: plan.updated_at });
  report.record('P4-regenerate-busy', busy.status === 503 && /busy/i.test(busy.body?.error || ''), `${busy.status}: ${busy.body?.error}`);
  rmode = 'ok';

  report.start('Planner lists, and plans that are not ready');
  await step('P4-not-ready', async () => {
    const { data: failed } = await admin.from('ai_project_plans').insert({ project_id: IDS.website, created_by: ids.pm, status: 'failed', error: 'test', source: { file_name: `failed-${RUN}.pdf` }, tasks: [] }).select('id, updated_at').single();
    created.plans.push(failed.id);
    report.status('P4-not-ready', await api('pm', 'PATCH', `/api/ai/planner/plans/${failed.id}`, { tasks: plan.tasks.map(pick), updated_at: failed.updated_at }), 409, 'only a plan ready for review can be edited');
  });
  await step('P4-team-list', async () => {
    const r = payload(await api('pm', 'GET', `/api/ai/planner/team?project_id=${IDS.website}`));
    const emp1 = (r?.team || []).find((m) => m.id === ids.emp1); const emp2 = (r?.team || []).find((m) => m.id === ids.emp2);
    report.record('P4-team-list', r?.me === ids.pm && emp1?.skills?.includes('React') && emp2 && emp2.skills.length === 0 && typeof emp1.open_hours === 'number' && !(r.team || []).some((m) => m.id === ids.superadmin),
      `${(r?.team || []).length} people the manager may assign, with skills (or none) and workload`);
  });
  report.status('P4-team-employee', await api('emp1', 'GET', `/api/ai/planner/team?project_id=${IDS.website}`), 403, 'an employee cannot list the team for planning');
  await step('P4-projects-list', async () => {
    const r = payload(await api('pm', 'GET', '/api/ai/planner/projects')) || [];
    report.record('P4-projects-list', r.some((p) => p.id === IDS.website), `${r.length} project(s) the manager may plan`);
  });
  report.status('P4-projects-employee', await api('emp1', 'GET', '/api/ai/planner/projects'), 403);
}

// ==================================================================== Phase 4: the page in a browser
async function phase4Browser(ids) {
  report.start('The planner page in a browser');
  const { chromium } = createRequire(`${ROOT}/package.json`)('playwright');
  const browser = await chromium.launch({ executablePath: chromePath(), headless: true });
  const pageAs = async (who, viewport = { width: 1366, height: 900 }) => {
    const ctx = await browser.newContext({ viewport });
    await ctx.addCookies(S[who].cookie.split('; ').map((kv) => { const i = kv.indexOf('='); return { name: kv.slice(0, i), value: kv.slice(i + 1), url: env.appUrl }; }));
    return ctx.newPage();
  };
  const open = async (page, p) => { await page.goto(env.appUrl + p, { waitUntil: 'load', timeout: 120000 }); await page.waitForLoadState('networkidle', { timeout: 20000 }).catch(() => {}); };
  const seenText = (page, text, timeout = 20000) => page.getByText(text, { exact: false }).first().waitFor({ timeout }).then(() => true).catch(() => false);
  const planApi = async (id) => payload(await api('pm', 'GET', `/api/ai/planner/plans/${id}`));
  try {
    await step('B-employee', async () => {
      const page = await pageAs('emp1');
      await open(page, '/manager/ai-planner');
      report.record('B-employee', await seenText(page, 'You need a manager role') && !(await page.getByRole('button', { name: /Generate plan/ }).count()), 'an employee sees the manager-only message, not the planner');
    });
    await step('B-project-button', async () => {
      const page = await pageAs('pm');
      await open(page, `/projects/${IDS.website}`);
      await page.getByRole('tab', { name: /Client & Settings/ }).click().catch(() => {});
      const link = page.getByRole('link', { name: /Plan with AI/ });
      await link.first().waitFor({ timeout: 20000 }).catch(() => {});
      report.record('B-project-button', ((await link.first().getAttribute('href').catch(() => '')) || '').includes(`/manager/ai-planner?project=${IDS.website}`), '"Plan with AI" on the project opens the planner for it');
    });

    const page = await pageAs('pm');
    await open(page, `/manager/ai-planner?project=${IDS.website}`);
    await step('B-form', async () => {
      const team = page.getByRole('list', { name: 'Team' });
      await team.getByText(PERSONAS.emp2.name).waitFor({ timeout: 30000 });
      const meera = team.locator('li', { hasText: PERSONAS.emp2.name });
      const arjun = team.locator('li', { hasText: PERSONAS.emp1.name });
      report.record('B-form-skills', (await meera.getByText('No skills listed').count()) === 1 && (await arjun.getByText('React', { exact: true }).count()) === 1,
        'the team shows each person\'s skills, and "No skills listed" for Meera');
      report.record('B-form-warning', await seenText(page, 'Suggestions for people without skills listed use their role and workload only'), 'and explains what that means');
      const self = page.getByRole('checkbox', { name: PERSONAS.pm.name });
      report.record('B-form-self', (await self.count()) === 0 || !(await self.isChecked()), 'the manager is not ticked by default');
    });
    let planId = null;
    await step('B-generate', async () => {
      mode = 'ok'; tmode = 'ok';
      await page.locator('#planner-file').setInputFiles({ name: `browser-${RUN}.pdf`, mimeType: 'application/pdf', buffer: specPdf(`Browser spec ${RUN}`, 2) });
      await page.locator('#planner-deadline').fill(isoDate(new Date(Date.now() + 45 * 864e5)));
      await page.getByRole('button', { name: /Generate plan/ }).click();
      await page.waitForURL(/\/manager\/ai-planner\/[0-9a-f-]{36}/, { timeout: 30000 });
      planId = page.url().split('/').pop();
      created.plans.push(planId);
      const ready = await seenText(page, 'All changes saved', 60000);
      report.record('B-generate', ready && (await page.locator('[data-task-key]').count()) === 6, `the plan page shows progress, then ${await page.locator('[data-task-key]').count()} tasks to review`);
      report.record('B-skills-warning', ((await page.locator('[data-warning="skills_missing"]').innerText().catch(() => '')) || '').includes(PERSONAS.emp2.name), 'the missing-skills warning names Meera');
    });
    if (!planId) return;
    await step('B-edit-title', async () => {
      const title = page.locator('[aria-label="Title of t1"]');
      await title.fill(`Browser edit ${RUN}`);
      await title.press('Tab');
      const saved = await until(async () => by((await planApi(planId)), 't1').title === `Browser edit ${RUN}`);
      await page.reload({ waitUntil: 'load' });
      await seenText(page, 'All changes saved', 30000);
      report.record('B-edit-title', !!saved && (await page.locator('[aria-label="Title of t1"]').inputValue()) === `Browser edit ${RUN}`, 'a title edited on the page is saved and still there after reloading');
    });
    await step('B-assign', async () => {
      const beforeIds = by(await planApi(planId), 't4').assignee_ids || [];
      await page.locator('[role="group"][aria-label="People on t4"]').getByRole('button', { name: PERSONAS.emp2.name }).click();
      const want = beforeIds.includes(ids.emp2) ? beforeIds.filter((x) => x !== ids.emp2) : [...beforeIds, ids.emp2];
      const saved = await until(async () => JSON.stringify([...(by(await planApi(planId), 't4').assignee_ids || [])].sort()) === JSON.stringify([...want].sort()));
      report.record('B-assign', !!saved, 'changing who works on a task is saved');
    });
    await step('B-recalculate', async () => {
      await page.getByRole('button', { name: /Recalculate dates/ }).click();
      report.record('B-recalculate', await seenText(page, 'Dates recalculated'), 'Recalculate dates works from the page');
    });
    await step('B-regenerate', async () => {
      rmode = 'ok';
      await page.getByRole('button', { name: 'Regenerate t1' }).click();
      await page.locator('[aria-label="Note for regenerating t1"]').fill('Shorter please');
      await page.getByRole('button', { name: 'Rewrite this task' }).click();
      await seenText(page, 'Task rewritten', 30000);
      report.record('B-regenerate', (await page.locator('[aria-label="Title of t1"]').inputValue()) === 'Build the item form with validation', 'Regenerate rewrites the task on the page');
    });
    await step('B-delete', async () => {
      await page.getByRole('button', { name: 'Delete t6' }).click();
      await page.locator('[data-task-key="t6"]').getByRole('button', { name: 'Delete', exact: true }).click();
      const gone = await until(async () => !by(await planApi(planId), 't6').key);
      report.record('B-delete', !!gone && (await page.locator('[data-task-key="t6"]').count()) === 0, 'deleting a task removes it and is saved');
    });
    await step('B-approve', async () => {
      await page.getByRole('button', { name: /Approve & create \d+ tasks/ }).click();
      const dialog = page.getByRole('dialog');
      await dialog.waitFor({ timeout: 10000 });
      const listsPeople = (await dialog.getByText(PERSONAS.emp1.name).count()) > 0;
      await dialog.getByRole('button', { name: 'Create tasks' }).click();
      const done = await seenText(page, 'tasks created in', 60000);
      const p = await planApi(planId);
      report.record('B-approve', listsPeople && done && p?.status === 'created' && (p.tasks || []).every((t) => t.created_task_id),
        `the confirmation lists who gets what; the tasks are created (${p?.creation?.created} of ${p?.creation?.total}) and the plan shows them`);
      const mine = (p?.tasks || []).find((t) => (t.assignee_ids || []).includes(ids.emp1));
      if (mine) {
        const emp = await pageAs('emp1');
        await open(emp, '/tasks');
        report.record('B-my-tasks', await seenText(emp, mine.title, 30000), `the employee sees "${mine.title}" in My Tasks`);
      }
    });
    await step('B-phone', async () => {
      const phone = await pageAs('pm', { width: 390, height: 844 });
      await open(phone, `/manager/ai-planner/${planId}`);
      await seenText(phone, 'All changes saved', 30000);
      const wide = await phone.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      await open(phone, '/manager/ai-planner');
      const wideList = await phone.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      report.record('B-phone', wide <= 1 && wideList <= 1, `no sideways scrolling at phone width (plan ${wide}px, list ${wideList}px)`);
    });
  } finally {
    await browser.close();
  }
}
const by = (p, key) => (p?.tasks || []).find((t) => t.key === key) || {};

// ==================================================================== Phase 5: approve & create (API)
async function phase5(ids, planId) {
  report.start('Approve & create');
  const url = `/api/ai/planner/plans/${planId}`;
  const get = async (id = planId) => payload(await api('pm', 'GET', `/api/ai/planner/plans/${id}`));
  const approve = (who, id, body = {}) => api(who, 'POST', `/api/ai/planner/plans/${id}/approve`, body);
  const finish = async (id) => { let r; for (let i = 0; i < 20; i++) { r = await approve('pm', id); if (r.status !== 202) break; } return r; };
  let plan = await get();
  if (!plan?.tasks?.length) { report.record('P5-setup', false, 'no plan'); return; }
  const startedAt = new Date().toISOString();

  const blocked = await approve('pm', planId, { updated_at: plan.updated_at });
  report.record('P5-blocked', blocked.status === 400 && /starts? before a task/.test(blocked.body?.error || '') && (await get())?.status === 'ready', `${blocked.status}: ${blocked.body?.error}`);
  plan = payload(await api('pm', 'PATCH', url, { tasks: plan.tasks.map(pick), updated_at: plan.updated_at, recalculate: true })) || plan;

  report.status('P5-employee', await approve('emp1', planId, { updated_at: plan.updated_at }), 403, 'an employee cannot approve');
  report.status('P5-other-manager', await approve('pm2', planId, { updated_at: plan.updated_at }), 404, "another manager cannot approve it");
  report.status('P5-stale', await approve('pm', planId, { updated_at: '2020-01-01T00:00:00+00:00' }), 409, 'an out-of-date page cannot approve');

  await step('P5-not-assignable', async () => {
    const saved = plan.tasks;
    await admin.from('ai_project_plans').update({ tasks: saved.map((t, i) => (i === 0 ? { ...t, assignee_ids: [ids.superadmin] } : t)) }).eq('id', planId);
    const fresh = await get();
    const r = await approve('pm', planId, { updated_at: fresh.updated_at });
    await admin.from('ai_project_plans').update({ tasks: saved }).eq('id', planId);
    report.record('P5-not-assignable', r.status === 400 && /can no longer be assigned/.test(r.body?.error || '') && !(await get()).tasks.some((t) => t.created_task_id), `${r.status}: ${r.body?.error} (nothing created)`);
  });
  await step('P5-inactive', async () => {
    const someoneOnIt = plan.tasks.some((t) => t.assignee_ids.includes(ids.emp2));
    if (!someoneOnIt) { report.record('P5-inactive', true, 'skipped: nobody inactive to test'); return; }
    await admin.from('user_profiles').update({ is_active: false }).eq('id', ids.emp2);
    try {
      const fresh = await get();
      const r = await approve('pm', planId, { updated_at: fresh.updated_at });
      report.record('P5-inactive', r.status === 400 && /no longer active/.test(r.body?.error || ''), `${r.status}: ${r.body?.error}`);
    } finally {
      await admin.from('user_profiles').update({ is_active: true }).eq('id', ids.emp2);
    }
  });

  plan = await get();
  const first = await approve('pm', planId, { updated_at: plan.updated_at });
  const p1 = payload(first);
  report.record('P5-in-parts', first.status === 202 && p1?.status === 'creating' && p1?.creation?.created === 3, `first request: ${first.status}, ${p1?.creation?.created} of ${p1?.creation?.total} created`);
  report.status('P5-edit-while-creating', await api('pm', 'PATCH', url, { tasks: plan.tasks.map(pick), updated_at: plan.updated_at }), 409, 'the plan cannot be edited while its tasks are created');
  const both = await Promise.all([approve('pm', planId), approve('pm', planId)]);
  report.record('P5-two-windows', both.some((r) => r.status === 409) || both.every((r) => [200, 202].includes(r.status)), `two windows at once: ${both.map((r) => r.status).join(', ')}`);
  const last = await finish(planId);
  const done = last?.status === 200 ? payload(last) : await get();
  report.record('P5-created', done?.status === 'created' && done.tasks.every((t) => t.created_task_id), `${done?.status}: ${done?.creation?.created} of ${done?.creation?.total}`);

  await step('P5-tasks', async () => {
    const createdIds = done.tasks.map((t) => t.created_task_id);
    const { data: rows } = await admin.from('tasks').select('id, name, description, priority, status, start_date, due_date, estimated_hours, created_by, project_id').in('id', createdIds);
    const byId = new Map((rows || []).map((r) => [r.id, r]));
    const same = done.tasks.every((t) => {
      const r = byId.get(t.created_task_id);
      return r && r.name === t.title && r.priority === t.priority && r.status === 'todo' && String(r.start_date).slice(0, 10) === t.start_date && String(r.due_date).slice(0, 10) === t.due_date
        && Number(r.estimated_hours) === t.estimated_hours && r.created_by === ids.pm && r.project_id === IDS.website && (!t.acceptance_criteria.length || r.description.includes('Acceptance criteria:'));
    });
    report.record('P5-tasks', (rows || []).length === done.tasks.length && same, `${(rows || []).length} tasks with the planned title, priority, dates, hours and description`);
    const { data: links } = await admin.from('task_assignees').select('task_id, user_id').in('task_id', createdIds);
    const people = done.tasks.every((t) => JSON.stringify((links || []).filter((l) => l.task_id === t.created_task_id).map((l) => l.user_id).sort()) === JSON.stringify([...t.assignee_ids].sort()));
    report.record('P5-people', people, 'each task has exactly the planned people');
    const idOf = new Map(done.tasks.map((t) => [t.key, t.created_task_id]));
    const want = done.tasks.flatMap((t) => t.depends_on.map((d) => `${idOf.get(t.key)}>${idOf.get(d)}`)).sort();
    const { data: deps } = await admin.from('task_dependencies').select('task_id, depends_on_task_id').in('task_id', createdIds);
    const got = (deps || []).map((d) => `${d.task_id}>${d.depends_on_task_id}`).sort();
    report.record('P5-dependencies', JSON.stringify(got) === JSON.stringify(want), `${got.length} dependencies, as planned`);
    const { data: twice } = await admin.from('tasks').select('id').eq('project_id', IDS.website).in('name', done.tasks.map((t) => t.title)).gte('created_at', startedAt);
    report.record('P5-no-duplicates', (twice || []).length === done.tasks.length, `${(twice || []).length} tasks for ${done.tasks.length} planned (none twice)`);
  });
  await step('P5-one-notice', async () => {
    const { data: notes } = await admin.from('notifications').select('id, message, dedupe_key').eq('user_id', ids.emp1).gte('created_at', startedAt);
    const summary = (notes || []).filter((n) => n.dedupe_key === `ai-plan:${planId}`);
    const perTask = (notes || []).filter((n) => !n.dedupe_key && done.tasks.some((t) => (n.message || '').includes(`"${t.title}"`)));
    report.record('P5-one-notice', summary.length === 1 && perTask.length === 0, `${summary.length} summary notice ("${summary[0]?.message}"), ${perTask.length} per-task notices`);
  });
  await step('P5-my-tasks', async () => {
    const list = payload(await api('emp1', 'GET', '/api/me/tasks?view=assigned')) || [];
    const mine = done.tasks.filter((t) => t.assignee_ids.includes(ids.emp1));
    report.record('P5-my-tasks', mine.length > 0 && mine.every((t) => list.some((x) => x.id === t.created_task_id)), `the employee's My Tasks has their ${mine.length} new task(s)`);
  });
  report.status('P5-twice', await approve('pm', planId, { updated_at: done.updated_at }), 409, 'approving again creates nothing');
  report.status('P5-edit-created', await api('pm', 'PATCH', url, { tasks: done.tasks.map(pick), updated_at: done.updated_at }), 409, 'an approved plan cannot be edited');
  report.status('P5-discard-created', await api('pm', 'DELETE', url), 409, 'a plan whose tasks exist cannot be discarded');

  // A plan made directly in the database, to test resuming and stopping
  const readyPlan = async (titles, over = {}) => {
    const day = isoDate();
    const tasks = titles.map((title, i) => ({
      key: `k${i}`, module: 'Test', title, description: 'Do it.', category: 'other', required_skills: [], priority: 'medium', estimated_hours: 2,
      depends_on: [], acceptance_criteria: ['Done'], deliverable: 'It', assignee_ids: [ids.emp1], suggested: { user_id: ids.emp1, match: 'workload', reason: 'test' },
      start_date: day, due_date: day, created_task_id: null, ...(over[i] || {}),
    }));
    const { data } = await admin.from('ai_project_plans').insert({
      project_id: IDS.website, created_by: ids.pm, status: 'ready', stage: 'test', tasks,
      inputs: { team_ids: [ids.emp1, ids.emp2], start_date: day, deadline: isoDate(new Date(Date.now() + 30 * 864e5)) }, source: { file_name: `direct-${RUN}.pdf` },
    }).select('*').single();
    created.plans.push(data.id);
    return data;
  };

  report.start('Resuming and stopping part-way');
  await step('P5-cut-off', async () => {
    const titles = [`Cut task A ${RUN}`, `Cut task B ${RUN}`];
    const p = await readyPlan(titles);
    // The run stopped right after creating task A, before noting its id
    const madeId = (await api('pm', 'POST', '/api/tasks', { name: titles[0], project_id: IDS.website, assignee_ids: [ids.emp1], description: 'x' })).body?.task?.id;
    const tasks = p.tasks.map((t, i) => (i === 0 ? { ...t, creating: { since: new Date(Date.now() - 60000).toISOString(), title: titles[0] } } : t));
    await admin.from('ai_project_plans').update({ status: 'creating', approved_by: ids.pm, tasks }).eq('id', p.id);
    const r = await finish(p.id);
    const after = r?.status === 200 ? payload(r) : await get(p.id);
    const { data: rows } = await admin.from('tasks').select('id').eq('project_id', IDS.website).eq('name', titles[0]);
    report.record('P5-cut-off', after?.status === 'created' && (rows || []).length === 1 && after.tasks[0].created_task_id === madeId, `the task made before the stop is used, not made again (${(rows || []).length} with that name)`);
  });
  await step('P5-stopped', async () => {
    const titles = [`Stop task A ${RUN}`, `Stop task B ${RUN}`, `Stop task C ${RUN}`];
    const p = await readyPlan(titles, { 1: { priority: 'not-a-priority' } });
    const r = await approve('pm', p.id, { updated_at: p.updated_at });
    const back = await get(p.id);
    report.record('P5-stopped', r.status === 400 && back?.status === 'ready' && /Stop task B/.test(back?.error || '') && !!back.tasks[0].created_task_id && !back.tasks[1].created_task_id,
      `${r.status}: back to review with "${back?.error}"; task A kept`);
    const keepA = back.tasks.map(pick).filter((t) => t.key !== 'k0').map((t) => ({ ...t, priority: 'high' }));
    report.status('P5-created-stays', await api('pm', 'PATCH', `/api/ai/planner/plans/${p.id}`, { tasks: keepA, updated_at: back.updated_at }), 400, 'a created task cannot be removed from the plan');
    const fix = back.tasks.map(pick); fix[1].priority = 'high'; fix[0].title = 'Renamed after creation';
    const fixed = payload(await api('pm', 'PATCH', `/api/ai/planner/plans/${p.id}`, { tasks: fix, updated_at: back.updated_at }));
    report.record('P5-created-read-only', fixed?.tasks?.[0]?.title === titles[0], 'edits to an already-created task are ignored');
    const r2 = await approve('pm', p.id, { updated_at: fixed.updated_at });
    const end = r2?.status === 200 ? payload(r2) : await get(p.id);
    const { data: rows } = await admin.from('tasks').select('id, name').eq('project_id', IDS.website).in('name', titles);
    report.record('P5-finished', end?.status === 'created' && (rows || []).length === 3, `approving again creates the rest (${(rows || []).length} tasks, A once)`);
  });
  await step('P5-discard', async () => {
    const p = await readyPlan([`Discard me ${RUN}`]);
    const r = await api('pm', 'DELETE', `/api/ai/planner/plans/${p.id}`);
    const list = payload(await api('pm', 'GET', '/api/ai/planner/plans')) || [];
    report.record('P5-discard', r.status === 200 && (list.find((x) => x.id === p.id)?.status === 'discarded'), 'a plan with nothing created can be discarded');
    report.status('P5-discard-other', await api('pm2', 'DELETE', `/api/ai/planner/plans/${p.id}`), 404);
  });
}

async function cleanup() {
  fake.close();
  await admin.from('user_profiles').update({ is_active: true }).eq('id', S.ids?.emp2 || '00000000-0000-4000-8000-000000000000');
  for (const p of S.skillsBefore || []) await admin.from('user_profiles').update({ skills: p.skills || [] }).eq('id', p.id);
  // Tasks created from this run's plans
  const { data: mine } = await admin.from('ai_project_plans').select('tasks').in('id', created.plans.length ? created.plans : ['00000000-0000-4000-8000-000000000000']);
  const madeIds = (mine || []).flatMap((p) => (p.tasks || []).map((t) => t.created_task_id)).filter(Boolean);
  if (madeIds.length) await admin.from('tasks').delete().in('id', madeIds);
  if (created.plans.length) await admin.from('ai_project_plans').delete().in('id', created.plans);
  if (created.tasks.length) await admin.from('tasks').delete().in('id', created.tasks);
  await admin.from('tasks').delete().like('name', `%${RUN}`);
}

main()
  .catch((e) => report.error('UNCAUGHT', e))
  .finally(async () => { await cleanup().catch((e) => report.error('CLEANUP', e)); const failed = report.summary(); process.exit(failed ? 1 : 0); });
