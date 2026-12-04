/**
 * AI Project Planner settings. Everything adjustable is a Render environment variable; the defaults are
 * conservative for Groq's free tier (8,000 tokens per minute, shared with the AI assistant).
 */
import { aiModel } from '../groq';

const num = (name: string, fallback: number) => Number(process.env[name]) || fallback;

export const PLANNER = {
  /** Largest PDF accepted (AI_PLANNER_MAX_PDF_MB, default 4 MB: uploads pass through Vercel to Render). */
  maxPdfBytes: () => num('AI_PLANNER_MAX_PDF_MB', 4) * 1024 * 1024,
  maxPages: 60,
  /** Text after cleanup: about 15,000 tokens, or 25 pages of dense text. */
  maxChars: 60_000,
  /** One requirements call per section of about 2,500 tokens; a short document is one section. */
  sectionChars: 10_000,
  singleSectionChars: 12_000,
  maxSections: 8,
  /** Text below this after cleanup means a scanned PDF (no text layer). */
  minChars: 200,
  maxTeam: 25,
  maxNotes: 2000,
  /** Plans started per person per day, and for the whole organisation per day. */
  dailyPerUser: () => num('AI_PLANNER_DAILY_LIMIT_USER', 3),
  dailyPerOrg: () => num('AI_PLANNER_DAILY_LIMIT_ORG', 10),
  /** The planner's model (AI_PLANNER_MODEL), else the assistant's. */
  model: () => process.env.AI_PLANNER_MODEL || aiModel(),
  requirementsTokens: () => num('AI_PLANNER_REQUIREMENTS_TOKENS', 900),
  /** Longest task-draft answer (about 40 tasks). */
  tasksTokens: () => num('AI_PLANNER_TASKS_TOKENS', 5000),
  /** Tokens one request may use in total (prompt + answer): under Groq's free-tier 8,000 per minute. Raise on a paid plan. */
  tpmBudget: () => num('AI_PLANNER_TPM_BUDGET', 7600),
  callTimeoutMs: () => num('AI_PLANNER_TIMEOUT_MS', 60_000),
  /** A plan still "generating" with no progress saved for this long was cut off (restart, deploy) and is resumed. */
  staleMs: () => num('AI_PLANNER_STALE_MS', 3 * 60 * 1000),
  /** Regenerating single tasks: at most this many per plan (AI_PLANNER_REGENERATE_LIMIT). */
  regenerateLimit: () => num('AI_PLANNER_REGENERATE_LIMIT', 20),
  /** Approval: tasks created per request (AI_PLANNER_CREATE_BATCH) and time per request; the page asks again until all exist. */
  createBatch: () => num('AI_PLANNER_CREATE_BATCH', 40),
  createBudgetMs: () => num('AI_PLANNER_CREATE_BUDGET_MS', 20_000),
  /** Waiting for AI capacity (429): at most this many waits per call, each at most 60 s. */
  capacityRetries: 3,
};
