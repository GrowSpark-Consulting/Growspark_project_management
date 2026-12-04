/**
 * One planner call to Groq that must come back as JSON of a known shape. JSON mode is requested; the reply is
 * parsed and checked with zod; an unusable reply gets one repair attempt with the exact problem. When Groq's
 * per-minute limit is reached (429) the call waits (at most 60 s, a few times) instead of failing, since the plan is
 * generated in the background. Every call is counted in ai_usage (kind 'planner', or the caller's kind, such as
 * 'breakdown') for the AI Usage page.
 */
import type { ZodType } from 'zod';
import { groqChat, ProviderError, type ChatResult } from '../groq';
import { PLANNER } from './config';
import { REPAIR_USER } from './prompts';

/* eslint-disable @typescript-eslint/no-explicit-any */

/** A step that could not finish; the message is shown to the manager. retryable: the Retry button can help. */
export class PlannerStepError extends Error {
  constructor(message: string, public retryable = true) {
    super(message);
    this.name = 'PlannerStepError';
  }
}

class UnusableAnswer extends Error {}

export interface CallContext {
  admin: any;
  /** The plan's owner: usage is counted for them. */
  userId: string;
  /** Called before each wait for AI capacity (saves progress, so the plan is not mistaken for a stopped one). */
  onWait?: (message: string) => Promise<void>;
  /** The ai_usage type the calls are counted under (default 'planner'; task breakdowns use 'breakdown'). */
  kind?: 'planner' | 'breakdown';
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The JSON object inside a reply (tolerates code fences or text around it). */
export function parseJsonObject(content: string): unknown {
  const t = content.trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '').trim();
  const start = t.indexOf('{');
  const end = t.lastIndexOf('}');
  if (start < 0 || end < start) throw new UnusableAnswer('the reply has no JSON object');
  try {
    return JSON.parse(t.slice(start, end + 1));
  } catch {
    throw new UnusableAnswer('the reply is not valid JSON');
  }
}

async function recordUsage(cc: CallContext, model: string, result: ChatResult | null, latencyMs: number, status: string) {
  await cc.admin.from('ai_usage').insert({
    user_id: cc.userId, kind: cc.kind || 'planner', provider: 'groq', model,
    input_tokens: result?.inputTokens || 0, output_tokens: result?.outputTokens || 0, latency_ms: latencyMs, status,
  }).then(() => undefined, () => undefined);
}

/** One request, waiting for capacity when Groq says the per-minute limit is reached. */
async function send(cc: CallContext, messages: any[], maxTokens: number, capacityRetries: number): Promise<ChatResult> {
  const model = PLANNER.model();
  for (let attempt = 0; ; attempt++) {
    const started = Date.now();
    try {
      const result = await groqChat({ model, messages, max_tokens: maxTokens, response_format: { type: 'json_object' } }, { timeoutMs: PLANNER.callTimeoutMs() });
      await recordUsage(cc, model, result, Date.now() - started, 'ok');
      return result;
    } catch (e) {
      await recordUsage(cc, model, null, Date.now() - started, e instanceof ProviderError && e.status ? `error ${e.status}` : 'error');
      if (e instanceof ProviderError && e.status === 429 && attempt < capacityRetries) {
        const wait = Math.min(Math.max(e.retryAfter ?? 20, 1), 60);
        await cc.onWait?.(`Waiting for AI capacity (about ${Math.round(wait)} s)`);
        await sleep(wait * 1000);
        continue;
      }
      // Groq refuses a reply that is not valid JSON in JSON mode with 400: treated like an unusable answer
      if (e instanceof ProviderError && e.status === 400) throw new UnusableAnswer('the reply was not valid JSON');
      if (e instanceof ProviderError && e.status === 429) throw new PlannerStepError('The AI is busy right now (rate limit). Retry in a few minutes.');
      if (e instanceof ProviderError && e.status === 413) throw new PlannerStepError("The request is larger than the AI's per-minute limit. Upload a shorter document.", false);
      if (e instanceof ProviderError) throw new PlannerStepError('The AI service did not answer. Retry in a few minutes.');
      throw e;
    }
  }
}

/**
 * Asks for one JSON object and returns it checked against `schema` (one repair attempt if needed). opts.capacityRetries:
 * how often to wait when the AI is busy (background work waits; a request the manager is waiting for does not).
 */
export async function askJson<T>(cc: CallContext, system: string, user: string, schema: ZodType<T>, maxTokens: number, opts: { capacityRetries?: number } = {}): Promise<T> {
  const messages: any[] = [{ role: 'system', content: system }, { role: 'user', content: user }];
  let problem = '';
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const result = await send(cc, messages, maxTokens, opts.capacityRetries ?? PLANNER.capacityRetries);
      const content = String(result.message?.content || '');
      const parsed = schema.safeParse(parseJsonObject(content));
      if (parsed.success) return parsed.data;
      const issue = parsed.error.issues[0];
      problem = `${issue?.path.join('.') || 'reply'}: ${issue?.message || 'wrong shape'}`;
      messages.push({ role: 'assistant', content: content.slice(0, 6000) });
    } catch (e) {
      if (!(e instanceof UnusableAnswer)) throw e;
      problem = e.message;
    }
    messages.push({ role: 'user', content: REPAIR_USER(problem) });
  }
  throw new PlannerStepError('The AI gave an answer that could not be used, twice. Retry in a moment.');
}
