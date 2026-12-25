import { settings, log } from '../../packages/shared/config.js';
import { connect, newRedis, disconnect } from '../../packages/database/connection.js';
import { createApp } from './app.js';
import { ensureDemo } from '../../packages/database/match.js';
await connect();
await ensureDemo();
const redis = newRedis();
const rt = { stats: () => ({ connections: 0, head: 0 }) };
const server = createApp(redis, () => rt.stats()).listen(
  settings.PORT,
  process.env.BIND_HOST ?? '127.0.0.1',
  () => log.info({ port: settings.PORT }, 'listening'),
);
import { attach } from './realtime.js';
const stop = attach(server);
rt.stats = stop.stats;
for (const signal of ['SIGINT', 'SIGTERM'])
  process.once(signal, () => {
    stop();
    server.close(async () => {
      redis.disconnect();
      await disconnect();
    });
  });
