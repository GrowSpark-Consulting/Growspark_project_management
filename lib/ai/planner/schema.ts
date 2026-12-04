/**
 * The shapes the planner accepts from the AI. Everything the model returns is checked here before it is stored:
 * unknown keys are dropped, text is trimmed and shortened, lists are capped. Nothing from the model is trusted.
 */
import { z } from 'zod';
import { CATEGORIES, PRIORITIES, type Category, type DraftTask, type Priority } from './types';

/* eslint-disable @typescript-eslint/no-explicit-any */

const text = (max: number) => z.preprocess(
  (v) => (typeof v === 'number' ? String(v) : v),
  z.string().transform((s) => s.replace(/\s+/g, ' ').trim().slice(0, max)),
);
const list = (maxItems: number, maxChars = 200) => z.preprocess(
  (v) => (Array.isArray(v) ? v : v == null ? [] : [v]),
  z.array(z.union([text(maxChars), z.any().transform(() => '')])).transform((a) => a.filter(Boolean).slice(0, maxItems)),
);

const moduleSchema = z.object({
  name: text(120),
  summary: text(300).optional().default(''),
  features: list(15),
}).transform((m) => ({ ...m, summary: m.summary || '' }));

/** What one requirements call returns (one section of the document). */
export const requirementsSchema = z.object({
  objectives: list(10),
  modules: z.preprocess((v) => (Array.isArray(v) ? v : []), z.array(z.union([moduleSchema, z.any().transform(() => null)])))
    .transform((a) => a.filter((m): m is z.infer<typeof moduleSchema> => !!m && !!m.name).slice(0, 15)),
  frontend: list(20),
  backend: list(20),
  database: list(20),
  integrations: list(15),
  testing: list(15),
  deliverables: list(15),
  dependencies: list(15),
  unclear: list(15),
});

export type Requirements = z.infer<typeof requirementsSchema>;

export const LIST_KEYS = ['objectives', 'frontend', 'backend', 'database', 'integrations', 'testing', 'deliverables', 'dependencies', 'unclear'] as const;

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

/** Joins the sections' requirements: duplicates removed (case and punctuation ignored), modules merged by name. */
export function mergeRequirements(parts: Requirements[]): Requirements {
  const caps: Record<(typeof LIST_KEYS)[number], number> = { objectives: 12, frontend: 30, backend: 30, database: 25, integrations: 20, testing: 20, deliverables: 20, dependencies: 20, unclear: 20 };
  const out = Object.fromEntries(LIST_KEYS.map((k) => [k, [] as string[]])) as unknown as Requirements;
  for (const key of LIST_KEYS) {
    const seen = new Set<string>();
    for (const part of parts) for (const item of part[key] || []) {
      const n = norm(item);
      if (n && !seen.has(n)) { seen.add(n); (out[key] as string[]).push(item); }
    }
    (out as any)[key] = (out[key] as string[]).slice(0, caps[key]);
  }
  const modules = new Map<string, Requirements['modules'][number]>();
  for (const part of parts) for (const m of part.modules || []) {
    const n = norm(m.name);
    if (!n) continue;
    const existing = modules.get(n);
    if (!existing) { modules.set(n, { name: m.name, summary: m.summary, features: [...m.features] }); continue; }
    if (!existing.summary && m.summary) existing.summary = m.summary;
    const have = new Set(existing.features.map(norm));
    for (const f of m.features) if (!have.has(norm(f))) { existing.features.push(f); have.add(norm(f)); }
    existing.features = existing.features.slice(0, 25);
  }
  out.modules = [...modules.values()].slice(0, 20);
  return out;
}


// ---------------------------------------------------------------- the task draft

const CATEGORY_ALIASES: Record<string, string> = {
  api: 'api_integration', integration: 'api_integration', integrations: 'api_integration', 'api integration': 'api_integration',
  qa: 'testing', test: 'testing', tests: 'testing', ui: 'design', ux: 'design', 'ui ux': 'design',
  infrastructure: 'devops', ops: 'devops', deployment: 'devops', docs: 'documentation', management: 'project_management',
  'project management': 'project_management', front: 'frontend', 'front end': 'frontend', back: 'backend', 'back end': 'backend', data: 'database', db: 'database',
};
const category = z.preprocess((v) => {
  const s = String(v ?? '').toLowerCase().replace(/[-_]+/g, ' ').trim();
  const key = CATEGORY_ALIASES[s] || s.replace(/ /g, '_');
  return (CATEGORIES as readonly string[]).includes(key) ? key : 'other';
}, z.enum(CATEGORIES));
const priority = z.preprocess((v) => {
  const s = String(v ?? '').toLowerCase().trim();
  if (s === 'critical' || s === 'highest') return 'urgent';
  if (s === 'normal') return 'medium';
  return (PRIORITIES as readonly string[]).includes(s) ? s : 'medium';
}, z.enum(PRIORITIES));
const hours = z.preprocess((v) => {
  // A number, or the first number in text such as "about 3 hours"
  const n = typeof v === 'number' ? v : Number.parseFloat((String(v ?? '').match(/\d+(?:\.\d+)?/) || [''])[0]);
  return Number.isFinite(n) && n > 0 ? Math.round(Math.min(80, Math.max(1, n)) * 2) / 2 : 4;
}, z.number());

export const draftTaskSchema = z.object({
  key: text(24).optional().default(''),
  module: text(120).optional().default(''),
  title: text(80),
  description: text(600).optional().default(''),
  category,
  required_skills: list(6, 40),
  priority,
  estimated_hours: hours,
  depends_on: list(10, 24),
  acceptance_criteria: list(3, 200),
  deliverable: text(200).optional().default(''),
});

/** What the task-drafting call returns. Tasks that cannot be read are dropped, not the whole answer. */
export const aiTasksSchema = z.object({
  tasks: z.preprocess((v) => (Array.isArray(v) ? v : []), z.array(z.union([draftTaskSchema, z.any().transform(() => null)])))
    .transform((a) => a.filter((t): t is z.infer<typeof draftTaskSchema> => !!t && !!t.title)),
}).refine((d) => d.tasks.length > 0, { message: 'no usable tasks', path: ['tasks'] });

/** What regenerating one task returns. */
export const aiOneTaskSchema = z.object({ task: draftTaskSchema });

/** Gives every task a unique key (t1, t2, ... where missing or repeated), keeping the AI's references where they match. */
export function normalizeDraft(tasks: z.infer<typeof draftTaskSchema>[]): DraftTask[] {
  const used = new Set<string>();
  return tasks.map((t, i) => {
    let key = t.key.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 24) || `t${i + 1}`;
    if (used.has(key)) key = `t${i + 1}${used.has(`t${i + 1}`) ? `-${i}` : ''}`;
    used.add(key);
    return {
      key, module: t.module, title: t.title, description: t.description, category: t.category as Category,
      required_skills: t.required_skills, priority: t.priority as Priority, estimated_hours: t.estimated_hours,
      depends_on: t.depends_on.map((d) => d.replace(/[^A-Za-z0-9_-]/g, '')).filter(Boolean),
      acceptance_criteria: t.acceptance_criteria, deliverable: t.deliverable,
    };
  });
}

/** Shorter requirements for a smaller prompt: fewer items per list and features per module. */
export function compactRequirements(r: Requirements, level: number): Requirements {
  const n = Math.max(3, 15 - level * 4);
  const f = Math.max(2, 10 - level * 3);
  const out: any = { modules: r.modules.slice(0, Math.max(4, 20 - level * 5)).map((m) => ({ name: m.name, summary: level > 1 ? '' : m.summary, features: m.features.slice(0, f) })) };
  for (const key of LIST_KEYS) out[key] = (r[key] || []).slice(0, n);
  return out as Requirements;
}
