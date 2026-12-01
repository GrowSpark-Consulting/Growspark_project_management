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
 * One chat completion. On 429 (the free tier's per-minute token limit) it waits once for the time Groq asks for, when
 * that is at most 15 seconds, and tries again; otherwise the caller shows the data it has and says the AI is busy.
 */
export async function groqChat(body: { messages: any[]; tools?: any[]; tool_choice?: 'auto' | 'none'; max_tokens?: number }): Promise<ChatResult> {
  try {
    return await groqOnce(body);
  } catch (e) {
    if (e instanceof ProviderError && e.finalFromFailed) {
      return { message: { role: 'assistant', content: e.finalFromFailed }, inputTokens: 0, outputTokens: 0 };
    }
    if (e instanceof ProviderError && e.toolUseFailed) return groqOnce(body);
    if (e instanceof ProviderError && e.status === 429 && e.retryAfter != null && e.retryAfter <= 15) {
      await new Promise((resolve) => setTimeout(resolve, Math.max(1, e.retryAfter!) * 1000));
      return groqOnce(body);
    }
    throw e;
  }
}

async function groqOnce(body: { messages: any[]; tools?: any[]; tool_choice?: 'auto' | 'none'; max_tokens?: number }): Promise<ChatResult> {
  let res: Response;
  try {
    res = await fetch(`${baseUrl()}/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${process.env.GROQ_API_KEY}`, 'content-type': 'application/json' },
      // gpt-oss models think before answering; low effort keeps output tokens for the answer itself
      body: JSON.stringify({ model: aiModel(), temperature: 0.2, ...(aiModel().startsWith('openai/gpt-oss') ? { reasoning_effort: 'low', include_reasoning: false } : {}), ...body }),
      signal: AbortSignal.timeout(Number(process.env.AI_TIMEOUT_MS) || 20000),
    });
  } catch (e) {
    const err = e as Error & { cause?: { code?: string; message?: string } };
    // An Error object makes the logger use console.error, which production builds keep
    logger.error('AI provider unreachable', { cause: err.cause?.code || err.cause?.message }, err);
    throw new ProviderError(`AI provider unreachable: ${err.message}`);
  }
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
