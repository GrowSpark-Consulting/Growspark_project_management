/**
 * Suggesting a person for each task (no AI, pure). Candidates are the plan's team, already limited to people the
 * manager may assign. Score:
 *   + 4 per required skill the person lists (lower case, punctuation ignored, a small list of synonyms; at most 12),
 *     so a listed skill outweighs a loosely fitting role plus experience
 *   + 2 when their role or department fits the task's category ("Frontend Developer" for a frontend task)
 *   + up to 1 for recent completed work
 *   - their open work plus the hours already given to them in this plan, against their weekly capacity
 * Tasks are handed out in order, so work spreads instead of piling on one person. Every suggestion says why; when
 * nobody lists a matching skill or role it says it was chosen by workload only. Abilities are never invented.
 */
import type { Category, DraftTask, MatchKind, TeamMember } from './types';

const SYNONYMS: Record<string, string> = {
  js: 'javascript', 'java script': 'javascript', ts: 'typescript', reactjs: 'react', 'react js': 'react',
  nodejs: 'node', 'node js': 'node', nextjs: 'next', 'next js': 'next', vuejs: 'vue', 'vue js': 'vue',
  postgres: 'postgresql', psql: 'postgresql', pg: 'postgresql', mongo: 'mongodb', mysql: 'mysql', 'ms sql': 'sql server', mssql: 'sql server',
  css3: 'css', html5: 'html', tailwindcss: 'tailwind', py: 'python', golang: 'go', k8s: 'kubernetes',
  'rest api': 'rest', restapi: 'rest', 'restful api': 'rest', restful: 'rest', gql: 'graphql',
  qa: 'testing', test: 'testing', tests: 'testing', 'quality assurance': 'testing', 'unit testing': 'testing', 'manual testing': 'testing',
  'ui ux': 'ux', 'ui design': 'ui', 'ux design': 'ux', 'user experience': 'ux', 'user interface': 'ui',
  'amazon web services': 'aws', 'google cloud': 'gcp', 'ci cd': 'ci', cicd: 'ci',
};

/** One skill in comparable form: "React.js" -> "react", "Node JS" -> "node", "C#" stays "c#". */
export function normalizeSkill(skill: string): string {
  const s = String(skill || '').toLowerCase().replace(/\.(js|ts)\b/g, ' $1').replace(/[^a-z0-9+#]+/g, ' ').trim();
  return SYNONYMS[s] || s;
}

function skillMatches(required: string, has: string): boolean {
  if (!required || !has) return false;
  if (required === has) return true;
  // "react" fits "react native" and the other way round, as whole words only
  const a = ` ${required} `; const b = ` ${has} `;
  return (required.length >= 3 && b.includes(a)) || (has.length >= 3 && a.includes(b));
}

/** The team's skill words (no names), so the AI can use the same words in its tasks. */
export function skillVocabulary(team: TeamMember[], max = 60): string[] {
  const out = new Map<string, string>();
  for (const m of team) for (const s of m.skills) {
    const n = normalizeSkill(s);
    if (n && !out.has(n)) out.set(n, s.trim());
  }
  return [...out.values()].slice(0, max);
}

const CATEGORY_WORDS: Record<Category, string[]> = {
  frontend: ['frontend', 'front end', 'front-end', 'ui', 'web', 'react', 'angular', 'vue', 'mobile'],
  backend: ['backend', 'back end', 'back-end', 'api', 'server', 'node', 'java', 'python', 'php', '.net'],
  database: ['database', 'dba', 'data', 'sql'],
  api_integration: ['integration', 'api', 'backend', 'back end'],
  testing: ['qa', 'test', 'quality'],
  design: ['design', 'designer', 'ux', 'ui', 'graphic', 'creative', 'visual'],
  devops: ['devops', 'infrastructure', 'cloud', 'sre', 'operations', 'platform'],
  documentation: ['writer', 'documentation', 'content', 'technical writer'],
  project_management: ['manager', 'lead', 'coordinator', 'scrum', 'project'],
  other: [],
};
const GENERAL_DEV = ['developer', 'engineer', 'programmer', 'development', 'engineering'];
const DEV_CATEGORIES: Category[] = ['frontend', 'backend', 'database', 'api_integration', 'devops'];

/** Whether a role or department name fits the category: 2 = clearly, 1 = generally (a "Developer" for code), 0 = no. */
export function roleFit(category: Category, names: string[]): { score: number; name: string | null } {
  const lower = names.map((n) => ({ n, l: ` ${n.toLowerCase().replace(/[^a-z0-9.]+/g, ' ')} ` }));
  for (const { n, l } of lower) if (CATEGORY_WORDS[category].some((w) => l.includes(` ${w} `) || (w.length > 4 && l.includes(w)))) return { score: 2, name: n };
  if (DEV_CATEGORIES.includes(category)) for (const { n, l } of lower) if (GENERAL_DEV.some((w) => l.includes(w))) return { score: 1, name: n };
  return { score: 0, name: null };
}

/** Hours a person can give to project work in a week (75% of their available hours, at least 4). */
export function weeklyCapacity(m: TeamMember): number {
  return Math.max(4, m.available_hours * 0.75);
}

export interface Suggestion { user_id: string | null; match: MatchKind; reason: string }

/**
 * Suggests one person per task, in the given order. `planned` collects the hours handed out (also returned), so a
 * caller can see each person's share; `alreadyPlanned` starts from hours already given (regenerating one task).
 * Returns suggestions keyed by task key.
 */
export function suggestPeople(tasks: DraftTask[], team: TeamMember[], alreadyPlanned?: Map<string, number>): { byTask: Map<string, Suggestion>; planned: Map<string, number> } {
  const planned = new Map<string, number>(team.map((m) => [m.id, alreadyPlanned?.get(m.id) || 0]));
  const byTask = new Map<string, Suggestion>();
  const skillsOf = new Map(team.map((m) => [m.id, m.skills.map((s) => ({ raw: s.trim(), n: normalizeSkill(s) }))]));
  for (const task of tasks) {
    if (!team.length) { byTask.set(task.key, { user_id: null, match: 'none', reason: 'No team members were selected' }); continue; }
    const required = [...new Set(task.required_skills.map(normalizeSkill).filter(Boolean))];
    const scored = team.map((m) => {
      const has = skillsOf.get(m.id) || [];
      const matched = required.map((r) => has.find((h) => skillMatches(r, h.n))?.raw).filter((x): x is string => !!x);
      const fit = roleFit(task.category, [...m.roles, ...m.departments]);
      const load = (m.open_hours + (planned.get(m.id) || 0)) / weeklyCapacity(m);
      const score = Math.min(12, matched.length * 4) + fit.score + Math.min(1, m.completed_90d / 10) - load;
      return { m, matched, fit, load, score };
    });
    scored.sort((a, b) => b.score - a.score || a.load - b.load || a.m.name.localeCompare(b.m.name));
    const best = scored[0];
    const match: MatchKind = best.matched.length ? 'skills' : best.fit.score > 0 ? 'role' : 'workload';
    const parts: string[] = [];
    if (best.matched.length) parts.push(`Skills: ${[...new Set(best.matched)].join(', ')}`);
    if (best.fit.name) parts.push(`Role: ${best.fit.name}`);
    if (match === 'workload') parts.push(best.m.skills.length ? 'No listed skill matches this task; chosen by workload' : 'No skills listed; chosen by workload');
    parts.push(`${Math.round(best.m.open_hours)} h open, ${Math.round(best.m.available_hours)} h/week`);
    byTask.set(task.key, { user_id: best.m.id, match, reason: parts.join(' · ') });
    planned.set(best.m.id, (planned.get(best.m.id) || 0) + task.estimated_hours);
  }
  return { byTask, planned };
}
