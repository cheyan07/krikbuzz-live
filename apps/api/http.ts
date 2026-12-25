import express, { type ErrorRequestHandler } from 'express';
import { randomUUID } from 'node:crypto';
import helmet from 'helmet';
import { ZodError } from 'zod';
import mongoose from 'mongoose';
import type { Redis } from 'ioredis';
import { log, report, settings } from '../../packages/shared/config.js';

export class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}
export function base(redis: Redis) {
  const app = express();
  app.disable('x-powered-by');
  if (process.env.TRUST_PROXY === '1') app.set('trust proxy', 1);
  app.use(helmet());
  app.use((req, res, next) => {
    const id = randomUUID();
    res.set('X-Request-ID', id);
    res.set('Cache-Control', 'no-store');
    res.on('finish', () =>
      log.debug({ id, method: req.method, status: res.statusCode }, 'response'),
    );
    if (req.headers.origin && req.headers.origin !== settings.ORIGIN && req.method !== 'GET')
      throw new HttpError(403, 'Origin denied');
    next();
  });
  app.use(express.json({ limit: '12kb' }));
  app.get('/api/health', (_req, res) => {
    res.json({ status: 'ok' });
  });
  app.get('/api/ready', async (_req, res) => {
    const ok =
      mongoose.connection.readyState === 1 && (await redis.ping().catch(() => '')) === 'PONG';
    res.status(ok ? 200 : 503).json({ ready: ok });
  });
  return app;
}
export const errors: ErrorRequestHandler = (err, _req, res, next) => {
  if (res.headersSent) return next(err);
  if (err instanceof HttpError) return res.status(err.status).json({ error: err.message });
  if (err instanceof ZodError || err.type === 'entity.parse.failed')
    return res.status(400).json({ error: 'Invalid request' });
  if (err.type === 'entity.too.large') return res.status(413).json({ error: 'Request too large' });
  if (err.code === 11000) return res.status(409).json({ error: 'Already exists' });
  report(err);
  res.status(503).json({ error: 'Temporarily unavailable' });
};
