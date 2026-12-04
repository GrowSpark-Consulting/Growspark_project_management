// AI Smart Task Breakdown. Real users, real Next.js server (port 3100), real local database, a FAKE Groq server.
// Usage: start the app with GROQ_API_KEY=test GROQ_BASE_URL=http://127.0.0.1:56990/v1, then:
// node tests/local-e2e/ai-breakdown.mjs (after the seed).
// Covers: who may break down which task (signed out, clients, people outside the project, subtasks, unknown tasks);
// suggestions (checked and cleaned; assignees by the task rules; the parent's due date); too little information;
// unusable and busy AI; daily limits; one at a time; what the AI receives (no names, e-mails or ids; the role and skills);
// usage counted as 'breakdown'; creating the subtasks (parent, order, people, due date, hours, priority, dependencies,
// one notice per person); never twice (same suggestion again, two at once, the same titles from a new suggestion);
// refused lists; an employee breaking down their own task; manual subtasks still working; and the panel in a browser.
import http from 'node:http';
import { createRequire } from 'node:module';
import { loadEnv, adminClient, signIn, call, payload, Report, isoDate, chromePath, ROOT } from './lib.mjs';
import { seed, IDS, PERSONAS } from './seed.mjs';

const report = new Report('AI Smart Task Breakdown');
const RUN = Date.now().toString(36);
const env = loadEnv();
const admin = adminClient(env);
const S = {};
const step = async (id, fn) => { try { await fn(); } catch (e) { report.error(id, e); } };
const api = (who, method, urlPath, body) => call(env, who ? S[who] : null, method, urlPath, body);
const created = { tasks: [], usage: [] };

// ---------------------------------------------------------------- a fake Groq (OpenAI-compatible) server
// mode: ok | insufficient | garbage | busy | slow | dupes
let mode = 'ok';
const seen = [];
const SUBTASKS = [
  { title: 'Create Registration API', description: 'Implement a secure user registration endpoint.', estimatedHours: 3, priority: 'HIGH', order: 1, dependencies: [] },
  { title: 'Implement Login API', description: 'Endpoint that signs users in.', estimated_hours: 3, priority: 'high', order: 2, depends_on: [1] },
  { title: 'Implement Password Hashing', description: 'Hash passwords before saving them.', estimated_hours: 2, priority: 'urgent', order: 3, depends_on: [1] },
  { title: 'Integrate JWT Authentication', description: 'Issue and check tokens.', estimated_hours: 4, priority: 'medium', order: 4, depends_on: [2] },
  { title: 'Add Input Validation', description: 'Check every field.', estimated_hours: 'about 2', priority: 'medium', order: 5, depends_on: [1, 2] },
  { title: 'Write Unit Tests', description: 'Cover the flows.', estimated_hours: 500, priority: 'critical', order: 6, depends_on: [2, 3, 4, 5, 6] },
];
const fake = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => { raw += c; });
  req.on('end', () => {
    const body = JSON.parse(raw || '{}');
    const msgs = body.messages || [];
    seen.push({ at: Date.now(), mode, system: msgs[0]?.content || '', user: [...msgs].reverse().find((m) => m.role === 'user')?.content || '', all: JSON.stringify(msgs), json: body.response_format?.type });
    const reply = (content, status = 200, headers = {}) => {
      res.writeHead(status, { 'content-type': 'application/json', ...headers });
      res.end(JSON.stringify(status === 200 ? { choices: [{ message: { role: 'assistant', content } }], usage: { prompt_tokens: 800, completion_tokens: 400 } } : { error: { message: 'rate limited' } }));
    };
    if (mode === 'busy') return reply(null, 429, { 'retry-after': '1' });
    if (mode === 'garbage') return reply('Sure! First, think about authentication.');
    if (mode === 'insufficient') return reply(JSON.stringify({ insufficient: true, reason: 'The task only says "fix it" without saying what is broken.', questions: ['What is broken?', 'Where does it happen?'] }));
    if (mode === 'dupes') return reply(JSON.stringify({ subtasks: [...SUBTASKS.slice(0, 2), { title: 'create registration api', order: 7 }] }));
    if (mode === 'slow') return setTimeout(() => reply(JSON.stringify({ subtasks: SUBTASKS })), 3000);
    return reply(JSON.stringify({ subtasks: SUBTASKS }));
  });
});
const calls = (since) => seen.filter((s) => s.at >= since && /break one task of a software project/.test(s.system)).length;
const gen = (who, taskId, hint) => api(who, 'POST', `/api/tasks/${taskId}/ai-breakdown`, hint === undefined ? {} : { hint });
const confirm = (who, taskId, body) => api(who, 'POST', `/api/tasks/${taskId}/ai-breakdown/confirm`, body);
const asConfirm = (d) => d.subtasks.map((s) => ({ title: s.title, description: s.description, estimated_hours: s.estimated_hours, priority: s.priority, depends_on: s.depends_on }));
const childrenOf = async (taskId) => ((await admin.from('tasks').select('id, name, display_order, due_date, priority, estimated_hours, created_by, status, parent_task_id').eq('parent_task_id', taskId).order('display_order')).data || []);

async function main() {
  await new Promise((r) => fake.listen(56990, '127.0.0.1', r));
  report.start('Setup');
  const { ids } = await seed({ quiet: true });
  S.ids = ids;
  for (const key of ['superadmin', 'pm', 'pm2', 'emp1', 'emp2', 'outsider', 'client']) S[key] = await signIn(env, PERSONAS[key].email);
  const { data: before } = await admin.from('user_profiles').select('id, skills').in('id', [ids.emp1]);
  S.skillsBefore = before || [];
  await admin.from('user_profiles').update({ skills: ['React', 'Node.js'] }).eq('id', ids.emp1);
  const due = isoDate(new Date(Date.now() + 14 * 864e5));
  const mk = async (name, who = 'pm', extra = {}) => {
    const r = await api(who, 'POST', '/api/tasks', { name, project_id: IDS.website, description: 'Users must register, sign in with email and password, stay signed in securely, and reset their password.', priority: 'high', due_date: due, estimated_hours: 20, ...extra });
    const t = r.body?.task; if (t?.id) created.tasks.push(t.id); return t;
  };
  const parent = await mk(`Develop complete authentication ${RUN}`, 'pm', { assignee_ids: [ids.emp1] });
  report.record('SETUP', !!parent?.id, `parent task "${parent?.name}" assigned to ${PERSONAS.emp1.name}, due ${due}`);
  if (!parent?.id) return;

  report.start('Who may break down which task');
  report.status('BD-signed-out', await gen(null, parent.id), 401);
  report.status('BD-client', await gen('client', parent.id), 403, 'a client cannot');
  report.status('BD-outsider', await gen('outsider', parent.id), [403, 404], 'someone outside the project cannot');
  report.status('BD-unknown-task', await gen('pm', '00000000-0000-4000-8000-000000000000'), 404);
  const sub = (await api('pm', 'POST', '/api/tasks', { name: `Manual subtask ${RUN}`, project_id: IDS.website, parent_task_id: parent.id })).body?.task;
  if (sub?.id) created.tasks.push(sub.id);
  report.record('BD-manual-subtask', !!sub?.id && sub.parent_task_id === parent.id, 'adding a subtask by hand still works');
  report.status('BD-subtask-of-subtask', await gen('pm', sub?.id), 400, 'a subtask cannot be broken down again');
  report.status('BD-bad-hint', await gen('pm', parent.id, 'x'.repeat(501)), 400, 'a hint over 500 characters is refused');

  report.start('Suggestions');
  let since = Date.now(); mode = 'ok';
  const usage0 = (await admin.from('ai_usage').select('id', { count: 'exact', head: true }).eq('user_id', ids.pm).eq('kind', 'breakdown')).count || 0;
  const g1 = await gen('pm', parent.id);
  const d1 = payload(g1);
  report.record('BD-generate', g1.status === 200 && d1?.insufficient === false && /^[0-9a-f-]{36}$/.test(d1?.breakdown_id || '') && d1.subtasks.length === 6,
    `status ${g1.status}: ${d1?.subtasks?.length} suggestions`);
  const titles = (d1?.subtasks || []).map((s) => s.title);
  report.record('BD-existing-skipped', !titles.includes(`Manual subtask ${RUN}`) && titles[0] === 'Create Registration API', 'suggestions are numbered in order');
  const tests = (d1?.subtasks || []).find((s) => s.title === 'Write Unit Tests');
  report.record('BD-cleaned', tests?.estimated_hours === 40 && tests?.priority === 'urgent' && (d1?.subtasks || [])[0]?.priority === 'high' && (d1?.subtasks || []).find((s) => s.title === 'Add Input Validation')?.estimated_hours === 2
    && !(tests?.depends_on || []).includes(tests?.position), `500 h -> ${tests?.estimated_hours}, "critical" -> ${tests?.priority}, "HIGH" -> high, "about 2" -> 2, no self-dependency`);
  report.record('BD-assignees', JSON.stringify((d1?.assignees || []).map((a) => a.id)) === JSON.stringify([ids.emp1]) && d1?.due_date === due, `goes to ${(d1?.assignees || []).map((a) => a.name).join(', ')}, due ${d1?.due_date}`);
  await step('BD-prompt', async () => {
    const req = seen.filter((s) => s.at >= since).pop();
    const leaks = Object.values(PERSONAS).flatMap((p) => [p.name, p.email]).filter((v) => (req?.all || '').includes(v));
    report.record('BD-prompt', !!req && req.json === 'json_object' && req.user.includes(`Develop complete authentication ${RUN}`) && req.user.includes('React') && /Manual subtask/.test(req.user)
      && !leaks.length && !(req.all || '').includes(ids.emp1), leaks.length ? `sent: ${leaks.join(', ')}` : 'the task, project, existing subtasks, role and skills are sent; no names, e-mails or ids');
    const usage1 = (await admin.from('ai_usage').select('id', { count: 'exact', head: true }).eq('user_id', ids.pm).eq('kind', 'breakdown')).count || 0;
    report.record('BD-usage', usage1 - usage0 === calls(since), `${usage1 - usage0} call counted as "breakdown"`);
  });
  report.record('BD-nothing-created', (await childrenOf(parent.id)).length === 1, 'suggesting creates nothing');

  mode = 'insufficient';
  const g2 = payload(await gen('pm', parent.id));
  report.record('BD-insufficient', g2?.insufficient === true && /fix it/.test(g2?.reason || '') && g2?.questions?.length === 2, `"${g2?.reason}" with ${g2?.questions?.length} questions`);
  since = Date.now(); mode = 'garbage';
  const g3 = await gen('pm', parent.id);
  report.record('BD-unusable', g3.status === 503 && /could not be used/.test(g3.body?.error || '') && calls(since) === 2, `${g3.status}: ${g3.body?.error} (${calls(since)} calls: one repair)`);
  mode = 'busy';
  const g4 = await gen('pm', parent.id);
  report.record('BD-busy', g4.status === 503 && /busy/i.test(g4.body?.error || ''), `${g4.status}: ${g4.body?.error}`);
  mode = 'slow';
  const both = await Promise.all([gen('pm', parent.id), new Promise((r) => setTimeout(r, 300)).then(() => gen('pm', parent.id))]);
  report.record('BD-one-at-a-time', both.map((r) => r.status).sort().join() === '200,409', `two at once: ${both.map((r) => r.status).join(', ')}`);
  mode = 'ok';
  await step('BD-limit', async () => {
    // Fill emp2's daily allowance (the server's own limit), try once more, then give it back
    const limit = payload(await api('superadmin', 'GET', '/api/ai/usage?days=1'))?.limits?.breakdown_per_user || 10;
    const today = `${isoDate()}T00:00:00Z`;
    const used = (await admin.from('ai_usage').select('id', { count: 'exact', head: true }).eq('user_id', ids.emp2).eq('kind', 'breakdown').eq('status', 'ok').gte('created_at', today)).count || 0;
    const rows = Array.from({ length: Math.max(0, limit - used) }, () => ({ user_id: ids.emp2, kind: 'breakdown', provider: 'groq', model: 'test', status: 'ok' }));
    const { data } = rows.length ? await admin.from('ai_usage').insert(rows).select('id') : { data: [] };
    const r = await gen('emp2', parent.id);
    if ((data || []).length) await admin.from('ai_usage').delete().in('id', data.map((x) => x.id));
    report.record('BD-limit', r.status === 429 && /for today/.test(r.body?.error || ''), `${r.status}: ${r.body?.error} (limit ${limit} a day)`);
  });

  report.start('Creating the subtasks');
  const g5 = payload(await gen('pm', parent.id));
  const list = asConfirm(g5);
  list[0].title = `Create the registration API ${RUN}`;
  list.splice(2, 1); // drop one suggestion
  list.forEach((s) => { s.depends_on = s.depends_on.filter((d) => d <= list.length && d !== 3).map((d) => (d > 3 ? d - 1 : d)); });
  list.push({ title: `Document the sign-in flow ${RUN}`, description: 'Short guide.', estimated_hours: 1, priority: 'low', depends_on: [1] });
  const startedAt = new Date().toISOString();
  const c1 = await confirm('pm', parent.id, { breakdown_id: g5.breakdown_id, subtasks: list });
  const made = payload(c1)?.subtasks || [];
  const kids = (await childrenOf(parent.id)).filter((k) => made.some((m) => m.id === k.id));
  report.record('BD-created', c1.status === 201 && made.length === list.length && kids.length === list.length
    && kids.every((k, i) => k.parent_task_id === parent.id && k.display_order === i + 1 && String(k.due_date).slice(0, 10) === due && k.created_by === ids.pm && k.status === 'todo'),
    `${c1.status}: ${made.length} subtasks under the task, in order, due ${due}`);
  report.record('BD-values', kids.every((k, i) => k.name === list[i].title && k.priority === list[i].priority && Number(k.estimated_hours) === list[i].estimated_hours), 'with the edited titles, priorities and hours');
  await step('BD-people-deps', async () => {
    const madeIds = made.map((m) => m.id);
    created.tasks.push(...madeIds);
    const { data: links } = await admin.from('task_assignees').select('task_id, user_id').in('task_id', madeIds);
    report.record('BD-people', madeIds.every((id) => (links || []).filter((l) => l.task_id === id).map((l) => l.user_id).join() === ids.emp1), `each subtask is assigned to ${PERSONAS.emp1.name}`);
    const want = list.flatMap((s, i) => s.depends_on.map((d) => `${madeIds[i]}>${madeIds[d - 1]}`)).sort();
    const { data: deps } = await admin.from('task_dependencies').select('task_id, depends_on_task_id').in('task_id', madeIds);
    report.record('BD-dependencies', JSON.stringify((deps || []).map((d) => `${d.task_id}>${d.depends_on_task_id}`).sort()) === JSON.stringify(want), `${want.length} dependencies, as confirmed`);
    const { data: notes } = await admin.from('notifications').select('id, message, dedupe_key').eq('user_id', ids.emp1).gte('created_at', startedAt);
    const summary = (notes || []).filter((n) => n.dedupe_key === `ai-breakdown:${g5.breakdown_id}`);
    const perTask = (notes || []).filter((n) => !n.dedupe_key && list.some((s) => (n.message || '').includes(`"${s.title}"`)));
    report.record('BD-one-notice', summary.length === 1 && perTask.length === 0, `${summary.length} notice ("${summary[0]?.message}"), ${perTask.length} per subtask`);
  });
  const again = await confirm('pm', parent.id, { breakdown_id: g5.breakdown_id, subtasks: list });
  report.record('BD-same-again', again.status === 200 && JSON.stringify((payload(again)?.subtasks || []).map((s) => s.id)) === JSON.stringify(made.map((m) => m.id)) && (await childrenOf(parent.id)).length === 1 + made.length,
    `${again.status}: the same subtasks returned, none created twice`);
  await step('BD-two-at-once', async () => {
    const g = payload(await gen('pm', parent.id));
    const l = asConfirm(g).map((s, i) => ({ ...s, title: `${s.title} B${RUN}`, depends_on: s.depends_on }));
    const before = (await childrenOf(parent.id)).length;
    const r = await Promise.all([confirm('pm', parent.id, { breakdown_id: g.breakdown_id, subtasks: l }), confirm('pm', parent.id, { breakdown_id: g.breakdown_id, subtasks: l })]);
    const after = await childrenOf(parent.id);
    created.tasks.push(...after.map((k) => k.id));
    report.record('BD-two-at-once', after.length - before === l.length && r.some((x) => x.status === 201), `two windows: ${r.map((x) => x.status).join(', ')}; ${after.length - before} created`);
    // The same titles from a NEW suggestion (another window, or after a restart): not created again
    const g2b = payload(await gen('pm', parent.id));
    const same = await confirm('pm', parent.id, { breakdown_id: g2b.breakdown_id, subtasks: l });
    const mixed = await confirm('pm', parent.id, { breakdown_id: (payload(await gen('pm', parent.id)) || {}).breakdown_id, subtasks: [l[0], { ...l[1], title: `Brand new step ${RUN}` }] });
    report.record('BD-just-created', same.status === 200 && mixed.status === 409 && (await childrenOf(parent.id)).length === after.length,
      `same titles from a new suggestion: ${same.status} (returned, not created); some of them: ${mixed.status}`);
  });

  report.start('Refused lists');
  const g6 = payload(await gen('pm', parent.id));
  const base = asConfirm(g6).map((s) => ({ ...s, title: `${s.title} C${RUN}` }));
  report.status('BD-loop', await confirm('pm', parent.id, { breakdown_id: g6.breakdown_id, subtasks: [{ ...base[0], depends_on: [2] }, { ...base[1], depends_on: [1] }] }), 400, 'dependencies in a circle');
  report.status('BD-dup-titles', await confirm('pm', parent.id, { breakdown_id: g6.breakdown_id, subtasks: [base[0], { ...base[1], title: base[0].title.toUpperCase() }] }), 400, 'two subtasks with the same title');
  report.status('BD-too-many', await confirm('pm', parent.id, { breakdown_id: g6.breakdown_id, subtasks: Array.from({ length: 11 }, (_, i) => ({ ...base[0], title: `S${i} ${RUN}`, depends_on: [] })) }), 400, 'more than 10');
  report.status('BD-empty', await confirm('pm', parent.id, { breakdown_id: g6.breakdown_id, subtasks: [] }), 400, 'none');
  report.status('BD-bad-hours', await confirm('pm', parent.id, { breakdown_id: g6.breakdown_id, subtasks: [{ ...base[0], estimated_hours: 99, depends_on: [] }] }), 400, 'over 40 hours');
  report.status('BD-confirm-outsider', await confirm('outsider', parent.id, { breakdown_id: g6.breakdown_id, subtasks: [{ ...base[0], depends_on: [] }] }), [403, 404], 'someone outside the project cannot create them');
  report.status('BD-other-users-suggestion', await confirm('emp1', parent.id, { breakdown_id: g6.breakdown_id, subtasks: [{ ...base[0], depends_on: [] }] }), 409, "someone else's suggestion cannot be used");

  report.start('An employee on their own task');
  await step('BD-employee', async () => {
    const own = await mk(`Build the profile page ${RUN}`, 'pm', { assignee_ids: [ids.emp1] });
    const g = payload(await gen('emp1', own.id));
    report.record('BD-employee-generate', g?.insufficient === false && JSON.stringify((g.assignees || []).map((a) => a.id)) === JSON.stringify([ids.emp1]), 'the employee gets suggestions; the subtasks will be theirs');
    const other = payload(await gen('emp2', own.id));
    report.record('BD-employee-other-task', other?.insufficient === false && (other.assignees || []).length === 0, "a teammate may break down someone else's task, but cannot assign it to them");
    const startedAt2 = new Date().toISOString();
    const c = await confirm('emp1', own.id, { breakdown_id: g.breakdown_id, subtasks: asConfirm(g).slice(0, 3).map((s) => ({ ...s, depends_on: s.depends_on.filter((d) => d <= 3) })) });
    const kidsOwn = await childrenOf(own.id);
    created.tasks.push(...kidsOwn.map((k) => k.id));
    const { data: links } = await admin.from('task_assignees').select('user_id').in('task_id', kidsOwn.map((k) => k.id));
    const { data: notes } = await admin.from('notifications').select('id').eq('user_id', ids.emp1).gte('created_at', startedAt2);
    report.record('BD-employee-create', c.status === 201 && kidsOwn.length === 3 && (links || []).every((l) => l.user_id === ids.emp1) && kidsOwn.every((k) => k.created_by === ids.emp1) && (notes || []).length === 0,
      `${c.status}: 3 subtasks, assigned to themselves, no notice to themselves`);
  });
}

// ---------------------------------------------------------------- the panel in a browser
async function browserPart() {
  report.start('The panel in a browser');
  const { chromium } = createRequire(`${ROOT}/package.json`)('playwright');
  const browser = await chromium.launch({ executablePath: chromePath(), headless: true });
  try {
    const task = (await api('pm', 'POST', '/api/tasks', { name: `Set up payments ${RUN}`, project_id: IDS.website, description: 'Customers pay by card at checkout; refunds from the admin page; receipts by e-mail.', assignee_ids: [S.ids.emp1], priority: 'high', due_date: isoDate(new Date(Date.now() + 10 * 864e5)) })).body?.task;
    if (task?.id) created.tasks.push(task.id);
    for (const [label, viewport] of [['desktop', { width: 1366, height: 900 }], ['phone', { width: 390, height: 844 }]]) {
      await step(`UI-${label}`, async () => {
        const ctx = await browser.newContext({ viewport });
        await ctx.addCookies(S.emp1.cookie.split('; ').map((kv) => { const i = kv.indexOf('='); return { name: kv.slice(0, i), value: kv.slice(i + 1), url: env.appUrl }; }));
        const page = await ctx.newPage();
        await page.goto(`${env.appUrl}/projects/${IDS.website}?task=${task.id}`, { waitUntil: 'load', timeout: 120000 });
        await page.getByRole('tab', { name: /Subtasks/ }).click({ timeout: 30000 });
        if (label === 'desktop') {
          mode = 'ok';
          await page.getByRole('button', { name: /Break Down with AI/ }).click();
          await page.locator('[data-breakdown-row]').first().waitFor({ timeout: 30000 });
          const rows = await page.locator('[data-breakdown-row]').count();
          await page.locator('[aria-label="Title of subtask 1"]').fill(`Connect the card payments ${RUN}`);
          await page.getByRole('button', { name: 'Remove subtask 2' }).click();
          await page.getByRole('button', { name: /Add a subtask/ }).click();
          await page.locator(`[aria-label="Title of subtask ${rows}"]`).fill(`Email the receipts ${RUN}`);
          await page.getByRole('button', { name: /^Create \d+ subtasks$/ }).click();
          await page.getByText('subtasks created').first().waitFor({ timeout: 30000 });
          const kids = await childrenOf(task.id);
          created.tasks.push(...kids.map((k) => k.id));
          const listed = await page.getByText(`Connect the card payments ${RUN}`).count();
          report.record('UI-create', kids.length === rows && kids.some((k) => k.name === `Email the receipts ${RUN}`) && !kids.some((k) => k.name === 'Implement Login API') && listed > 0,
            `suggested ${rows}, removed one, added one: ${kids.length} subtasks created and listed in the task`);
        } else {
          mode = 'ok';
          await page.getByRole('button', { name: /Break Down with AI/ }).click();
          await page.locator('[data-breakdown-row]').first().waitFor({ timeout: 30000 });
          const wide = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
          report.record('UI-phone', wide <= 1, `no sideways scrolling at phone width (${wide}px)`);
        }
        await ctx.close();
      });
    }
  } finally {
    await browser.close();
  }
}

async function cleanup() {
  fake.close();
  for (const p of S.skillsBefore || []) await admin.from('user_profiles').update({ skills: p.skills || [] }).eq('id', p.id);
  if (created.usage.length) await admin.from('ai_usage').delete().in('id', created.usage);
  const ids = [...new Set(created.tasks)];
  if (ids.length) await admin.from('tasks').delete().in('id', ids);
  await admin.from('tasks').delete().like('name', `%${RUN}%`);
}

main()
  .then(() => browserPart())
  .catch((e) => report.error('UNCAUGHT', e))
  .finally(async () => { await cleanup().catch((e) => report.error('CLEANUP', e)); const failed = report.summary(); process.exit(failed ? 1 : 0); });
