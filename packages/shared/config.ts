import { config } from 'dotenv';
import { z } from 'zod';
import pino from 'pino';
config({ quiet: true });
export const settings = z
  .object({
    MONGO_URL: z.string().startsWith('mongodb'),
    REDIS_URL: z.url({ protocol: /^rediss?$/ }),
    JWT_SECRET: z.string().min(48).optional(),
    ORIGIN: z.url(),
    AI_URL: z.url(),
    PORT: z.coerce.number().int().min(1).max(65535),
    VAPID_PUBLIC: z.string().default(''),
    VAPID_PRIVATE: z.string().default(''),
    VAPID_CONTACT: z.string().default(''),
  })
  .parse(process.env);
export const log = pino({
  redact: [
    'password',
    'token',
    'authorization',
    'req.headers.authorization',
    '*.password',
    '*.token',
  ],
});
export function report(error: unknown) {
  log.error(
    {
      kind: error instanceof Error ? error.name : 'Unknown',
      code: error && typeof error === 'object' && 'code' in error ? error.code : undefined,
    },
    'operation failed',
  );
}

export function redisNamespace(mongo: string, redis: string, environment: string) {
  const db = new URL(mongo).pathname.slice(1);
  const logical = new URL(redis).pathname.slice(1) || '0';
  return (
    'krik-' + [environment, db, logical].map((part) => Buffer.from(part).toString('hex')).join('-')
  );
}
export const namespace = redisNamespace(
  settings.MONGO_URL,
  settings.REDIS_URL,
  process.env.REDIS_NAMESPACE || 'local',
);
