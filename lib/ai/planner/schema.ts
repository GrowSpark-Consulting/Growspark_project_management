/**
 * The shapes the planner accepts from the AI. Everything the model returns is checked here before it is stored:
 * unknown keys are dropped, text is trimmed and shortened, lists are capped. Nothing from the model is trusted.
 */
import { z } from 'zod';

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

