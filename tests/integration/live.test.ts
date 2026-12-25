import { namespace } from '../../packages/shared/config.js';
import { afterAll, beforeAll, test, expect } from 'vitest';
import { once } from 'node:events';
import { setTimeout as wait } from 'node:timers/promises';
import { createServer, type Server } from 'node:http';
import { WebSocket } from 'ws';
import mongoose from 'mongoose';
import request from 'supertest';
import { connect, disconnect, newRedis } from '../../packages/database/connection.js';
import { ensureDemo, snapshot, Ball } from '../../packages/database/match.js';
import { User } from '../../packages/database/users.js';
import { createApp } from '../../apps/api/app.js';
import { attach } from '../../apps/api/realtime.js';
import { tick, flush } from '../../apps/simulator/tick.js';
const redis = newRedis(),
  app = createApp(redis);
const servers: Server[] = [];
const stops: (() => void)[] = [];
const sockets: WebSocket[] = [];
beforeAll(async () => {
  await connect();
  await ensureDemo();
  for (let n = 0; n < 2; n++) {
    const server = createServer(app);
    stops.push(attach(server));
    servers.push(server);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
  }
});
afterAll(async () => {
  for (const s of sockets) s.terminate();
  for (const stop of stops) stop();
  for (const server of servers) server.close();
  redis.disconnect();
  if (/^test_[0-9a-f]{16}$/.test(mongoose.connection.name))
    await mongoose.connection.dropDatabase();
  await disconnect();
});
const root = '/api/matches/demo';
async function client(index: number, since: number, received: number[]) {
  const addr = servers[index].address();
  if (!addr || typeof addr === 'string') throw Error();
  const socket = new WebSocket('ws://127.0.0.1:' + addr.port + '/ws?matchId=demo&since=' + since);
  sockets.push(socket);
  socket.on('message', (msg) => {
    const row = JSON.parse(msg.toString());
    expect(row.type).toBe('ball');
    received.push(row.seq);
  });
  await once(socket, 'open');
  return socket;
}
test('demo and simulate access, durable history and writer fencing', async () => {
  expect((await request(app).get('/api/matches')).body.matches[0].id).toBe('demo');
  await request(app)
    .post(root + '/simulate')
    .expect(401);
  const { body } = await request(app)
    .post('/api/auth/signup')
    .send({ name: 'Live', email: 'live@test.com', password: 'Example123!' })
    .expect(200);
  const simulate = () =>
    request(app)
      .post(root + '/simulate')
      .set('Authorization', 'Bearer ' + body.token);
  await simulate().expect(403);
  await User.updateOne({ _id: body.user.id }, { role: 'admin' });
  await simulate().expect(200);
  await Promise.all([tick(), tick()]);
  expect((await snapshot()).seq).toBe(1);
  await ensureDemo();
  expect((await snapshot()).seq).toBe(1);
  await request(app)
    .get(root + '/balls?since=-1')
    .expect(400);
  expect(
    (await request(app).get(root + '/balls?since=0')).body.balls.map((b: { seq: number }) => b.seq),
  ).toEqual([1]);
});
test('rollback and replay across two instances during unpublished and repeated events', async () => {
  const before = (await snapshot()).seq;
  await expect(
    mongoose.connection.transaction(async (session) => {
      await Ball.deleteOne({ seq: before }, { session });
      throw Error('rollback');
    }),
  ).rejects.toThrow('rollback');
  expect(await Ball.countDocuments()).toBe(before);
  const a: number[] = [],
    b: number[] = [];
  const socket = await client(0, before, a);
  await client(1, before, b);
  // The admin endpoint may have just produced a no-ball. Respect the free hit.
  const freeHit = (await snapshot()).state.innings.at(-1)!.freeHit;
  await tick(true, freeHit ? { kind: 'bat', runs: 0 } : { kind: 'wicket' });
  await flush(redis);
  await wait(500);
  socket.terminate();
  for (let n = 0; n < 8; n++) await tick(true, { kind: 'bat', runs: 1 });
  await client(1, a.at(-1) ?? before, a);
  await tick(true);
  await flush(redis);
  await redis.publish(namespace + ':demo:balls', '1');
  await tick(true);
  await wait(850);
  const expected = Array.from({ length: 11 }, (_, i) => before + i + 1);
  expect(a).toEqual(expected);
  expect(b).toEqual(expected);
  expect((await request(app).get(root + '/snapshot')).body.seq).toBe(expected.at(-1));
});
