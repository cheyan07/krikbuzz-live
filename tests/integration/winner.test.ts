import { test, expect, afterAll } from 'vitest';
import { once } from 'node:events';
import request from 'supertest';
import mongoose from 'mongoose';
import { connect, disconnect, newRedis } from '../../packages/database/connection.js';
import { ensureDemo, snapshot, Ball, Archive } from '../../packages/database/match.js';
import { Pick, Settlement } from '../../packages/database/picks.js';
import { createApp } from '../../apps/api/app.js';
import { tick } from '../../apps/simulator/tick.js';
import { settle } from '../../apps/worker/settle.js';
const r = newRedis();
afterAll(async () => {
  r.disconnect();
  if (/^test_[0-9a-f]{16}$/.test(mongoose.connection.name))
    await mongoose.connection.dropDatabase();
  await disconnect();
});
test('audit F1: a three with one needed ends at five and pays ten points', async () => {
  await connect();
  await ensureDemo();
  const a = request(createApp(r));
  if (r.status !== 'ready') await once(r, 'ready');
  const { body } = await a
    .post('/api/auth/signup')
    .send({ name: 'Fan', email: 'winner@example.test', password: 'Local-only-123' })
    .expect(200);
  const pick = (innings: number) =>
    a
      .post('/api/matches/demo/predictions')
      .set('Authorization', 'Bearer ' + body.token)
      .send({ innings, over: 1, bucket: '0-5' });
  const writers = await Promise.all([
    tick(false, { kind: 'no-ball', runs: 0 }),
    tick(false, { kind: 'no-ball', runs: 0 }),
  ]);
  expect(writers.filter(Boolean)).toHaveLength(1);
  await pick(1).expect(409, { error: 'Prediction window closed' });
  expect(await Pick.countDocuments()).toBe(0);
  await tick(true, { kind: 'bat', runs: 3 });
  for (let j = 0; j < 10; j++) await tick(true, { kind: 'wicket' });
  await pick(2).expect(200);
  await tick(true, { kind: 'bat', runs: 4 });
  const last = await tick(true, { kind: 'bat', runs: 3 });
  expect(last).toMatchObject({ runs: 1, bat: 1, total: 5, overRuns: 5, inningsEnd: true });
  const { state, seq } = await snapshot();
  expect(state.result).toContain('won by 10 wickets');
  expect(state.innings[1].batting[0]).toMatchObject({ runs: 5, balls: 2, fours: 1 });
  expect(state.innings[1].bowling[10]).toMatchObject({ runs: 5, balls: 2 });
  expect((await Archive.findOne({ innings: 2 }).lean())?.data.total).toBe(5);
  expect((await Ball.findOne({ seq }))?.label).toBe('1');
  expect((await Settlement.findOne({ seq }))?.runs).toBe(5);
  await Promise.all([settle(), settle(), settle()]);
  while (await settle()) {
    /* drain any remaining over */
  }
  expect(await settle()).toBe(false);
  expect(await Pick.findOne().lean()).toMatchObject({ points: 10, runs: 5, status: 'scored' });
  expect((await a.get('/api/matches/demo/leaderboard')).body.leaderboard[0]).toMatchObject({
    correct: 1,
    points: 10,
  });
}, 40000);
