/**
 * The AI provider for Phase 1: Groq only (OpenAI-compatible chat completions with tool calling), no fallback.
 * The key lives only in the server's environment (GROQ_API_KEY). GROQ_BASE_URL exists for local tests (a fake
 * server on localhost); anything other than Groq or localhost is refused.
 */

/* eslint-disable @typescript-eslint/no-explicit-any */
export class ProviderError extends Error {
  constructor(message: string, public status?: number, public retryAfter?: number) { super(message); }
}

const DEFAULT_BASE = 'https://api.groq.com/openai/v1';

export function aiConfigured(): boolean {
  return !!process.env.GROQ_API_KEY && process.env.AI_ENABLED !== 'false';
}

export function aiModel(): string {
  return process.env.GROQ_MODEL || 'openai/gpt-oss-20b';
}

function baseUrl(): string {
  const raw = (process.env.GROQ_BASE_URL || DEFAULT_BASE).replace(/\/$/, '');
  const u = new URL(raw);
  const local = ['127.0.0.1', 'localhost'].includes(u.hostname);
  if (!(u.protocol === 'https:' && u.hostname === 'api.groq.com') && !local) throw new ProviderError('GROQ_BASE_URL must be Groq or localhost');
  return raw;
}

export interface ChatResult { message: any; inputTokens: number; outputTokens: number }

export async function groqChat(body: { messages: any[]; tools?: any[]; tool_choice?: 'auto' | 'none'; max_tokens?: number }): Promise<ChatResult> {
  let res: Response;
  try {
    res = await fetch(`${baseUrl()}/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${process.env.GROQ_API_KEY}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: aiModel(), temperature: 0.2, ...body }),
      signal: AbortSignal.timeout(Number(process.env.AI_TIMEOUT_MS) || 20000),
    });
  } catch (e) {
    throw new ProviderError(`AI provider unreachable: ${(e as Error).message}`);
  }
  if (!res.ok) {
    const retry = Number(res.headers.get('retry-after'));
    throw new ProviderError(`AI provider answered ${res.status}`, res.status, Number.isFinite(retry) ? retry : undefined);
  }
  const json: any = await res.json();
  return {
    message: json?.choices?.[0]?.message || { role: 'assistant', content: '' },
    inputTokens: Number(json?.usage?.prompt_tokens) || 0,
    outputTokens: Number(json?.usage?.completion_tokens) || 0,
  };
}
