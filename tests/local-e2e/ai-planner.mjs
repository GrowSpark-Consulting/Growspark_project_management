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
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import pg from 'pg';
import { loadEnv, adminClient, signIn, call, payload, Report, isoDate } from './lib.mjs';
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

async function cleanup() {
  fake.close();
  for (const p of S.skillsBefore || []) await admin.from('user_profiles').update({ skills: p.skills || [] }).eq('id', p.id);
  if (created.plans.length) await admin.from('ai_project_plans').delete().in('id', created.plans);
  if (created.tasks.length) await admin.from('tasks').delete().in('id', created.tasks);
  await admin.from('tasks').delete().like('name', `%${RUN}`);
}

main()
  .catch((e) => report.error('UNCAUGHT', e))
  .finally(async () => { await cleanup().catch((e) => report.error('CLEANUP', e)); const failed = report.summary(); process.exit(failed ? 1 : 0); });
