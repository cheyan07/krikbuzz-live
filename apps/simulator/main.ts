import { connect, newRedis, disconnect } from '../../packages/database/connection.js';
import { ensureDemo } from '../../packages/database/match.js';
import { report, log } from '../../packages/shared/config.js';
import { tick, flush } from './tick.js';
import { setTimeout as wait } from 'node:timers/promises';
await connect();
await ensureDemo();
const redis = newRedis();
let running = true;
for (const signal of ['SIGINT', 'SIGTERM'])
  process.once(signal, () => {
    running = false;
  });
async function produce() {
  while (running) {
    try {
      const ball = await tick();
      if (ball) log.info({ seq: ball.seq, at: ball.at }, 'committed');
      await wait(ball ? Math.max(0, ball.at + 2500 - Date.now()) : 100);
    } catch (error) {
      report(error);
      await wait(300);
    }
  }
}
async function publish() {
  while (running) {
    try {
      await flush(redis);
    } catch (error) {
      report(error);
      await wait(700);
    }
    await wait(100);
  }
}
await Promise.all([produce(), publish()]);
redis.disconnect();
await disconnect();
