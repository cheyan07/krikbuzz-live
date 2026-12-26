import { z } from 'zod';
import { settings, log } from './config.js';

// Bounded 18 s client deadline; provider reads up to 10 s single / 12 s batch.
// No HTTP retry here. Only the Mongo worker can schedule a subsequent claim.
export const aiTimeoutMs = 18000;
export class InferenceBlocked extends Error {}
export class InferenceDeferred extends Error {
  constructor(public readonly retryAfterMs: number) {
    super('Inference deferred');
  }
}
type Route = 'moderate' | 'intent' | 'commentary' | 'commentary/batch' | 'summary' | 'receipt';
export async function infer<T>(
  route: Route,
  data: unknown,
  schema: z.ZodType<T>,
  operation?: string,
) {
  const result = await fetch(settings.AI_URL + '/' + route, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(operation ? { 'Idempotency-Key': operation } : {}),
    },
    body: JSON.stringify(data),
    signal: AbortSignal.timeout(aiTimeoutMs),
    redirect: 'error',
  });
  if (!result.ok) {
    const id = result.headers.get('X-Request-ID');
    log.warn(
      { request: id && /^[a-f0-9]{32}$/.test(id) ? id : undefined, route, status: result.status },
      'AI request failed',
    );
    if (result.headers.get('X-AI-Blocked') === '1') throw new InferenceBlocked('Inference blocked');
    if (result.headers.get('X-AI-Deferred') === '1') {
      const sec = Number(result.headers.get('Retry-After') || '60');
      const clampedMs = Math.max(5000, Math.min(300000, (Number.isFinite(sec) ? sec : 60) * 1000));
      throw new InferenceDeferred(clampedMs);
    }
    throw Error('Inference unavailable');
  }
  return schema.parse(await result.json());
}
