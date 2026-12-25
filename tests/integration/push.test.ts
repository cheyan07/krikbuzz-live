import { once } from 'node:events';
import request from 'supertest';
import { createApp } from '../../apps/api/app.js';
import { newRedis } from '../../packages/database/connection.js';
import { test, vi, expect, afterAll, beforeAll } from 'vitest';
import mongoose from 'mongoose';
import push from 'web-push';
import { settings } from '../../packages/shared/config.js';
import { connect, disconnect } from '../../packages/database/connection.js';
import { Subscription } from '../../packages/database/push.js';
import { Ball, ensureDemo } from '../../packages/database/match.js';
import { tick } from '../../apps/simulator/tick.js';
import { notify } from '../../apps/worker/notify.js';
beforeAll(async () => {
  await connect();
  await ensureDemo();
  Object.assign(settings, { VAPID_PUBLIC: 'mock', VAPID_PRIVATE: 'mock', VAPID_CONTACT: 'mock' });
});
afterAll(async () => {
  vi.restoreAllMocks();
  if (/^test_[0-9a-f]{16}$/.test(mongoose.connection.name))
    await mongoose.connection.dropDatabase();
  await disconnect();
});
test('ten transient failures retry exactly once after delay, then deduplicate', async () => {
  const send = vi.spyOn(push, 'sendNotification').mockRejectedValue(Error('offline'));
  for (let n = 0; n < 10; n++)
    await Subscription.create({
      userId: String(n),
      matchId: 'demo',
      endpoint: 'https://invalid.test/' + n,
      last: 0,
      auth: 'mock',
      p256dh: 'mock',
    });
  await tick(true, { kind: 'wicket' });
  await notify();
  await notify();
  expect(send).toHaveBeenCalledTimes(10);
  expect(await Ball.countDocuments({ pushPending: true })).toBe(1);
  expect(await Subscription.countDocuments({ last: 0 })).toBe(10);
  await Subscription.updateMany({}, { $set: { retryAt: 0 } });
  send.mockResolvedValue({ statusCode: 201, headers: {}, body: '' });
  await Promise.all([notify(), notify()]);
  await notify();
  expect(send).toHaveBeenCalledTimes(20);
  expect(await Ball.countDocuments({ pushPending: true })).toBe(0);
  expect(await Subscription.countDocuments({ last: 1 })).toBe(10);
}, 30000);

test('push ownership cannot silently follow a different login on one browser', async () => {
  const redis = newRedis();
  try {
    if (redis.status !== 'ready') await once(redis, 'ready');
    const app = request(createApp(redis));
    async function token(name: string) {
      const { body } = await app
        .post('/api/auth/signup')
        .send({ name, email: name + '@example.test', password: crypto.randomUUID() })
        .expect(200);
      return 'Bearer ' + body.token;
    }
    const owner = await token('Owner'),
      guest = await token('Guest');
    const path = '/api/matches/demo/push',
      endpoint = 'https://fcm.googleapis.com/test';
    await app
      .post(path)
      .set('Authorization', owner)
      .send({ endpoint, keys: { auth: 'A'.repeat(22), p256dh: 'B'.repeat(87) } })
      .expect(204);
    await app
      .post(path + '/status')
      .set('Authorization', guest)
      .send({ endpoint })
      .expect(200, { owned: false });
    await app.delete(path).set('Authorization', guest).send({ endpoint }).expect(204);
    await app
      .post(path + '/status')
      .set('Authorization', owner)
      .send({ endpoint })
      .expect(200, { owned: true });
    await app.delete(path).set('Authorization', owner).send({ endpoint }).expect(204);
    expect(await Subscription.exists({ endpoint })).toBeNull();
  } finally {
    redis.disconnect();
  }
});
