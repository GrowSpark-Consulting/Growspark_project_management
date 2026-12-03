import { describe, it, expect } from 'vitest';
import { normalizeSkill, suggestPeople, roleFit, skillVocabulary } from '@/lib/ai/planner/match';
import { cleanDependencies, workOrder, schedule, addWorkingDays, workingDaysBetween, firstWorkingDay } from '@/lib/ai/planner/schedule';
import { buildPlan, rescheduleTasks } from '@/lib/ai/planner/draft';
import { aiTasksSchema, normalizeDraft, mergeRequirements, requirementsSchema } from '@/lib/ai/planner/schema';
import type { DraftTask, TeamMember } from '@/lib/ai/planner/types';

const member = (id: string, over: Partial<TeamMember> = {}): TeamMember => ({
  id, name: id.toUpperCase(), skills: [], roles: [], departments: [], open_hours: 0, open_tasks: 0, overdue: 0,
  available_hours: 40, availability_is_default: true, completed_90d: 0, ...over,
});
const task = (key: string, over: Partial<DraftTask> = {}): DraftTask => ({
  key, module: 'Shop', title: `Task ${key}`, description: '', category: 'other', required_skills: [], priority: 'medium',
  estimated_hours: 6, depends_on: [], acceptance_criteria: [], deliverable: '', ...over,
});

describe('skills', () => {
  it('compares skills ignoring case, punctuation and common synonyms', () => {
    expect(normalizeSkill('React.js')).toBe('react');
    expect(normalizeSkill('ReactJS')).toBe('react');
    expect(normalizeSkill('Node JS')).toBe('node');
    expect(normalizeSkill('Postgres')).toBe('postgresql');
    expect(normalizeSkill('C#')).toBe('c#');
    expect(normalizeSkill('QA')).toBe('testing');
  });
  it('lists the team skill words once, without names', () => {
    const vocab = skillVocabulary([member('a', { skills: ['React', 'TypeScript'] }), member('b', { skills: ['react.js', 'Figma'] })]);
    expect(vocab).toEqual(['React', 'TypeScript', 'Figma']);
  });
  it('fits roles to categories', () => {
    expect(roleFit('frontend', ['Frontend Developer']).score).toBe(2);
    expect(roleFit('design', ['Graphic Designer']).score).toBe(2);
    expect(roleFit('backend', ['Software Developer']).score).toBe(1);
    expect(roleFit('design', ['Software Developer']).score).toBe(0);
  });
});

describe('suggesting people', () => {
  it('prefers the person with the required skills and says why', () => {
    const team = [member('ana', { skills: ['React', 'TypeScript'] }), member('ben', { skills: ['PostgreSQL'] })];
    const { byTask } = suggestPeople([task('t1', { required_skills: ['react'] }), task('t2', { required_skills: ['postgres'] })], team);
    expect(byTask.get('t1')).toMatchObject({ user_id: 'ana', match: 'skills' });
    expect(byTask.get('t1')!.reason).toContain('Skills: React');
    expect(byTask.get('t2')).toMatchObject({ user_id: 'ben', match: 'skills' });
  });
  it('uses the role when nobody lists the skill', () => {
    const team = [member('ana', { roles: ['Graphic Designer'] }), member('ben', { roles: ['Backend Developer'] })];
    const { byTask } = suggestPeople([task('t1', { category: 'design', required_skills: ['Figma'] })], team);
    expect(byTask.get('t1')).toMatchObject({ user_id: 'ana', match: 'role' });
  });
  it('falls back to workload, and says so, when nobody has skills or a fitting role', () => {
    const team = [member('busy', { open_hours: 60 }), member('free', { open_hours: 2 })];
    const { byTask } = suggestPeople([task('t1', { required_skills: ['Rust'] })], team);
    expect(byTask.get('t1')).toMatchObject({ user_id: 'free', match: 'workload' });
    expect(byTask.get('t1')!.reason).toMatch(/No skills listed; chosen by workload/);
  });
  it('spreads work instead of giving everything to one person', () => {
    const team = [member('a', { skills: ['React'] }), member('b', { skills: ['React'] })];
    const tasks = Array.from({ length: 6 }, (_, i) => task(`t${i}`, { required_skills: ['React'], estimated_hours: 16 }));
    const { planned } = suggestPeople(tasks, team);
    expect(planned.get('a')).toBe(48);
    expect(planned.get('b')).toBe(48);
  });
});

describe('dependencies', () => {
  it('removes missing and self dependencies and breaks loops', () => {
    const { tasks, unknown, cycles } = cleanDependencies([
      task('t1', { depends_on: ['t1', 'zz'] }), task('t2', { depends_on: ['t3'] }), task('t3', { depends_on: ['t2'] }),
    ]);
    expect(unknown).toEqual(['t1 -> zz']);
    expect(cycles).toHaveLength(1);
    expect(tasks.find((t) => t.key === 't1')!.depends_on).toEqual([]);
    const deps = tasks.filter((t) => t.key !== 't1').map((t) => t.depends_on.length);
    expect(deps.sort()).toEqual([0, 1]);
  });
  it('orders by dependencies, then priority', () => {
    const order = workOrder([task('a', { depends_on: ['b'] }), task('b'), task('c', { priority: 'urgent' })]).map((t) => t.key);
    expect(order.indexOf('b')).toBeLessThan(order.indexOf('a'));
    expect(order[0]).toBe('c');
  });
});

describe('dates', () => {
  it('counts working days only', () => {
    expect(firstWorkingDay('2026-12-05')).toBe('2026-12-07'); // Saturday -> Monday
    expect(addWorkingDays('2026-12-04', 1)).toBe('2026-12-07'); // Friday + 1 -> Monday
    expect(workingDaysBetween('2026-12-07', '2026-12-18')).toBe(10);
  });
  it('starts a task after its dependency and never on a weekend', () => {
    const team = [member('a'), member('b')];
    const r = schedule([
      { key: 't1', depends_on: [], estimated_hours: 30, assignee_ids: ['a'] },
      { key: 't2', depends_on: ['t1'], estimated_hours: 6, assignee_ids: ['b'] },
    ], team, '2026-12-07', '2026-12-31');
    const t1 = r.dates.get('t1')!; const t2 = r.dates.get('t2')!;
    expect(t1.start_date).toBe('2026-12-07');
    expect(t2.start_date > t1.due_date).toBe(true);
    for (const d of [t1.start_date, t1.due_date, t2.start_date, t2.due_date]) expect([0, 6]).not.toContain(new Date(`${d}T00:00:00Z`).getUTCDay());
  });
  it('queues one person\'s tasks one after another', () => {
    const r = schedule([
      { key: 't1', depends_on: [], estimated_hours: 12, assignee_ids: ['a'] },
      { key: 't2', depends_on: [], estimated_hours: 12, assignee_ids: ['a'] },
    ], [member('a')], '2026-12-07', '2026-12-31');
    expect(r.dates.get('t2')!.start_date >= r.dates.get('t1')!.due_date).toBe(true);
  });
  it('reports a deadline overrun instead of squeezing dates', () => {
    const r = schedule([{ key: 't1', depends_on: [], estimated_hours: 80, assignee_ids: ['a'] }], [member('a')], '2026-12-07', '2026-12-09');
    expect(r.overrunDays).toBeGreaterThan(0);
    expect(r.dates.get('t1')!.due_date > '2026-12-09').toBe(true);
  });
});

describe('building the plan', () => {
  it('suggests people, sets dates and writes warnings', () => {
    const team = [member('ana', { skills: ['React'] }), member('ben')];
    const { tasks, warnings } = buildPlan([
      task('t1', { required_skills: ['React'], estimated_hours: 8 }),
      task('t2', { depends_on: ['t1', 'missing'], required_skills: ['Rust'] }),
      task('t3', { depends_on: ['t4'] }), task('t4', { depends_on: ['t3'] }),
    ], team, { start_date: '2026-12-07', deadline: '2026-12-08' }, { proposed: 55, unclear: ['Payment provider'] });
    expect(tasks.every((t) => t.assignee_ids.length === 1 && t.start_date && t.due_date && t.created_task_id === null)).toBe(true);
    const codes = warnings.map((w) => w.code);
    expect(codes).toEqual(expect.arrayContaining(['skills_missing', 'cycles_removed', 'unknown_dependencies', 'tasks_capped', 'deadline_overrun', 'unclear_requirements']));
    expect(warnings.find((w) => w.code === 'skills_missing')!.message).toContain('BEN');
  });
  it('recalculates dates after the manager reassigns a task', () => {
    const team = [member('ana'), member('ben')];
    const first = buildPlan([task('t1', { estimated_hours: 24 }), task('t2', { estimated_hours: 24 })], team, { start_date: '2026-12-07', deadline: '2027-01-29' });
    const both = first.tasks.map((t) => ({ ...t, assignee_ids: ['ana'] }));
    const again = rescheduleTasks(both, team, { start_date: '2026-12-07', deadline: '2027-01-29' });
    const [a, b] = again.tasks.sort((x, y) => (x.start_date! < y.start_date! ? -1 : 1));
    expect(b.start_date! >= a.due_date!).toBe(true);
  });
});

describe('checking the AI answers', () => {
  it('cleans and limits the task draft', () => {
    const parsed = aiTasksSchema.parse({ tasks: [
      { key: 't1', title: 'Build the login page with a very long title that goes on and on and on and on and on and on', category: 'Front-End', priority: 'critical', estimated_hours: 500, required_skills: ['React', 3], depends_on: ['t9'], extra: 'dropped' },
      { title: '' },
      'not a task',
      { key: 't1', title: 'Second with the same key', estimated_hours: 'about 3', priority: 'whenever' },
    ] });
    expect(parsed.tasks).toHaveLength(2);
    const draft = normalizeDraft(parsed.tasks);
    expect(draft[0]).toMatchObject({ category: 'frontend', priority: 'urgent', estimated_hours: 80 });
    expect(draft[0].title.length).toBeLessThanOrEqual(80);
    expect(draft[1].key).not.toBe('t1');
    expect(draft[1]).toMatchObject({ estimated_hours: 3, priority: 'medium', category: 'other' });
    expect(() => aiTasksSchema.parse({ tasks: [] })).toThrow();
  });
  it('merges the requirements of the document parts without duplicates', () => {
    const a = requirementsSchema.parse({ modules: [{ name: 'Checkout', features: ['Pay by card'] }], backend: ['Order API'] });
    const b = requirementsSchema.parse({ modules: [{ name: 'checkout', features: ['pay by card', 'Refunds'] }], backend: ['order api', 'Stock sync'] });
    const m = mergeRequirements([a, b]);
    expect(m.modules).toHaveLength(1);
    expect(m.modules[0].features).toEqual(['Pay by card', 'Refunds']);
    expect(m.backend).toEqual(['Order API', 'Stock sync']);
  });
});
