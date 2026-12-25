import { pushRoutes } from './push.js';
import { socialRoutes } from './social.js';
import { predictionRoutes } from './predictions.js';
import { matchRoutes } from './matches.js';
import type { Redis } from 'ioredis';
import { base, errors } from './http.js';
import { authRoutes } from './auth.js';
import type { RealtimeStats } from './realtime.js';
export function createApp(redis: Redis, getRealtime?: () => RealtimeStats) {
  const app = base(redis);
  authRoutes(app, redis);
  matchRoutes(app, redis, getRealtime);
  predictionRoutes(app, redis);
  socialRoutes(app, redis);
  pushRoutes(app);
  app.use((_req, res) => {
    res.status(404).json({ error: 'Not found' });
  });
  app.use(errors);
  return app;
}
