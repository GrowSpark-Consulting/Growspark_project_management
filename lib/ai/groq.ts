/**
 * The AI provider for Phase 1: Groq only (OpenAI-compatible chat completions with tool calling), no fallback.
 * The key lives only in the server's environment (GROQ_API_KEY). GROQ_BASE_URL exists for local tests (a fake
 * server on localhost); anything other than Groq or localhost is refused.
 */

import { logger } from '@/lib/debug-logger';

/* eslint-disable @typescript-eslint/no-explicit-any */
export class ProviderError extends Error {
  toolUseFailed = false;
  /** For tool_use_failed: the text the model produced (Groq returns it), when it is the final JSON answer */
  finalFromFailed: string | null = null;
  constructor(message: string, public status?: number, public retryAfter?: number) { super(message); }
}

const DEFAULT_BASE = 'https://api.groq.com/openai/v1';

export function aiConfigured(): boolean {
  return !!process.env.GROQ_API_KEY && process.env.AI_ENABLED !== 'false';
}

export function aiModel(): string {
  return process.env.GROQ_MODEL || 'openai/gpt-oss-120b';
}

function baseUrl(): string {
  const raw = (process.env.GROQ_BASE_URL || DEFAULT_BASE).replace(/\/$/, '');
  const u = new URL(raw);
  const local = ['127.0.0.1', 'localhost'].includes(u.hostname);
  if (!(u.protocol === 'https:' && u.hostname === 'api.groq.com') && !local) throw new ProviderError('GROQ_BASE_URL must be Groq or localhost');
  return raw;
}

export interface ChatResult { message: any; inputTokens: number; outputTokens: number }

/**
 * What Groq last reported about its limits (response headers). Used to wait briefly before a call that would go over
 * the per-minute token limit, instead of being refused, and shown on the super admin usage page.
 */
export const providerLimits = {
  requestsPerDay: null as number | null, requestsLeft: null as number | null,
  tokensPerMinute: null as number | null, tokensLeft: null as number | null,
  tokensResetAt: 0, updatedAt: 0,
};

/** Groq durations look like "7.66s", "2m59.5s" or "120ms". */
function seconds(value: string | null): number | null {
  if (!value) return null;
  let total = 0; let matched = false;
  for (const [, n, unit] of value.matchAll(/([\d.]+)(ms|h|m|s)/g)) {
    matched = true;
    total += Number(n) * (unit === 'h' ? 3600 : unit === 'm' ? 60 : unit === 'ms' ? 0.001 : 1);
  }
  return matched ? total : null;
}

function readLimits(res: Response) {
  const num = (name: string) => { const v = Number(res.headers.get(name)); return res.headers.get(name) != null && Number.isFinite(v) ? v : null; };
  const reset = seconds(res.headers.get('x-ratelimit-reset-tokens'));
  providerLimits.requestsPerDay = num('x-ratelimit-limit-requests') ?? providerLimits.requestsPerDay;
  providerLimits.requestsLeft = num('x-ratelimit-remaining-requests') ?? providerLimits.requestsLeft;
  providerLimits.tokensPerMinute = num('x-ratelimit-limit-tokens') ?? providerLimits.tokensPerMinute;
  providerLimits.tokensLeft = num('x-ratelimit-remaining-tokens') ?? providerLimits.tokensLeft;
  if (reset != null) providerLimits.tokensResetAt = Date.now() + reset * 1000;
  providerLimits.updatedAt = Date.now();
}

/** Wait (at most 15 s) when Groq said too few tokens are left in this minute for the next call. */
async function pace(body: unknown, maxTokens: number) {
  const need = Math.ceil(JSON.stringify(body).length / 4) + maxTokens;
  const wait = providerLimits.tokensResetAt - Date.now();
  if (providerLimits.tokensLeft != null && providerLimits.tokensLeft < need && wait > 0) {
    await new Promise((resolve) => setTimeout(resolve, Math.min(wait, 15000)));
    providerLimits.tokensLeft = null;
  }
}

/**
 * One chat completion. On 429 (the free tier's per-minute token limit) it waits once for the time Groq asks for, when
 * that is at most 15 seconds, and tries again; otherwise the caller shows the data it has and says the AI is busy.
 */
/**
 * The request body. `model` overrides the default model (the planner can use its own); `response_format` asks for a
 * JSON object only (Groq's JSON mode).
 */
export type ChatBody = {
  messages: any[]; tools?: any[]; tool_choice?: 'auto' | 'none'; max_tokens?: number;
  model?: string; response_format?: { type: 'json_object' };
};
/** timeoutMs: how long to wait for the answer (default AI_TIMEOUT_MS, else 20 s). */
export type ChatOptions = { timeoutMs?: number };

export async function groqChat(body: ChatBody, options: ChatOptions = {}): Promise<ChatResult> {
  try {
    return await groqOnce(body, options);
  } catch (e) {
    if (e instanceof ProviderError && e.finalFromFailed) {
      return { message: { role: 'assistant', content: e.finalFromFailed }, inputTokens: 0, outputTokens: 0 };
    }
    if (e instanceof ProviderError && e.toolUseFailed) return groqOnce(body, options);
    if (e instanceof ProviderError && e.status === 429 && e.retryAfter != null && e.retryAfter <= 15) {
      await new Promise((resolve) => setTimeout(resolve, Math.max(1, e.retryAfter!) * 1000));
      return groqOnce(body, options);
    }
    throw e;
  }
}

async function groqOnce(body: ChatBody, options: ChatOptions = {}): Promise<ChatResult> {
  await pace(body, body.max_tokens || 600);
  let res: Response;
  try {
    res = await fetch(`${baseUrl()}/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${process.env.GROQ_API_KEY}`, 'content-type': 'application/json' },
      // gpt-oss models think before answering; low effort keeps output tokens for the answer itself
      body: JSON.stringify({ model: aiModel(), temperature: 0.2, ...((body.model || aiModel()).startsWith('openai/gpt-oss') ? { reasoning_effort: 'low', include_reasoning: false } : {}), ...body }),
      signal: AbortSignal.timeout(options.timeoutMs || Number(process.env.AI_TIMEOUT_MS) || 20000),
    });
  } catch (e) {
    const err = e as Error & { cause?: { code?: string; message?: string } };
    // An Error object makes the logger use console.error, which production builds keep
    logger.error('AI provider unreachable', { cause: err.cause?.code || err.cause?.message }, err);
    throw new ProviderError(`AI provider unreachable: ${err.message}`);
  }
  readLimits(res);
  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    logger.error('AI provider error', { status: res.status }, new Error(`Groq ${res.status}: ${detail.slice(0, 400)}`));
    const retry = Number(res.headers.get('retry-after'));
    const err = new ProviderError(`AI provider answered ${res.status}`, res.status, Number.isFinite(retry) ? retry : undefined);
    // Groq refuses a tool call the model wrote wrongly with 400 tool_use_failed: worth one more try
    err.toolUseFailed = res.status === 400 && detail.includes('tool_use_failed');
    if (err.toolUseFailed) {
      // The model sometimes "calls" a tool named JSON to deliver its answer: keep that answer instead of failing
      try {
        const gen = JSON.parse(JSON.parse(detail)?.error?.failed_generation || 'null');
        const args = typeof gen?.arguments === 'string' ? JSON.parse(gen.arguments) : gen?.arguments;
        if (args && (Array.isArray(args.analysis) || Array.isArray(args.recommendations))) err.finalFromFailed = JSON.stringify(args);
      } catch { /* not a usable answer */ }
    }
    throw err;
  }
  const json: any = await res.json();
  return {
    message: json?.choices?.[0]?.message || { role: 'assistant', content: '' },
    inputTokens: Number(json?.usage?.prompt_tokens) || 0,
    outputTokens: Number(json?.usage?.completion_tokens) || 0,
  };
}
