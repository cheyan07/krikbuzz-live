import { namespace } from '../../packages/shared/config.js';
import { test, expect, afterAll } from 'vitest';
import { once } from 'node:events';
import request from 'supertest';
import mongoose from 'mongoose';
import { connect, newRedis, disconnect } from '../../packages/database/connection.js';
import { Pick } from '../../packages/database/picks.js';
import { Archive, ensureDemo } from '../../packages/database/match.js';
import { innings } from '../../packages/cricket-engine/index.js';
import { createApp } from '../../apps/api/app.js';
import { tick } from '../../apps/simulator/tick.js';
import { settle } from '../../apps/worker/settle.js';
const redis = newRedis();
afterAll(async () => {
  redis.disconnect();
  if (/^test_[0-9a-f]{16}$/.test(mongoose.connection.name))
    await mongoose.connection.dropDatabase();
  await disconnect();
});
test('concurrent duplicates, illegal first ball lock and retry-safe scoring', async () => {
  await connect();
  await ensureDemo();
  const api = request(createApp(redis));
  if (redis.status !== 'ready') await once(redis, 'ready');
  const { body } = await api
    .post('/api/auth/signup')
    .send({ email: 'pick@test.com', password: 'Localpick123!', name: 'Fan' })
    .expect(200);
  const pick = (bucket: string, cycleId = 1) =>
    api
      .post('/api/matches/demo/predictions')
      .set('Authorization', 'Bearer ' + body.token)
      .send({ innings: 1, over: 1, bucket, cycleId });
  await pick('4').expect(400);
  await pick('6-10', 2).expect(409);
  expect((await Promise.all([pick('6-10'), pick('6-10')])).map((r) => r.status).sort()).toEqual([
    200, 409,
  ]);
  await tick(true, { kind: 'wide' });
  await pick('11+').expect(409);
  for (let n = 0; n < 6; n++) await tick(true, { kind: 'bat', runs: 1 });
  expect(await settle()).toBe(true);
  expect(await settle()).toBe(false);
  const board = () => api.get('/api/matches/demo/leaderboard').expect(200);
  const result = (await board()).body;
  expect(result.leaderboard[0]).toMatchObject({ name: 'Fan', rank: 1, correct: 1, points: 10 });
  expect((await board()).body).toEqual(result);
  const preview = () =>
    api.get('/api/matches/demo/leaderboard?view=top&user=' + body.user.id).expect(200);
  expect((await preview()).body).toEqual(result);
  expect((await preview()).body).toEqual(result);
  await Pick.insertMany(
    Array.from({ length: 65 }, (_, n) => ({
      matchId: 'demo',
      innings: 1,
      over: 1,
      cycleId: 1,
      userId: n.toString(16).padStart(24, '0'),
      name: 'Fan ' + n,
      bucket: '11+',
      points: 0,
      status: 'scored',
    })),
  );
  await redis.del(namespace + ':board:1:7');
  const all = (await board()).body.leaderboard;
  expect(all).toHaveLength(66);
  const me = all[65];
  const top = (
    await api.get('/api/matches/demo/leaderboard?view=top&user=' + me.userId).expect(200)
  ).body.leaderboard;
  expect(top).toEqual([...all.slice(0, 50), me]);
  expect(await redis.zcard(namespace + ':board:1:7')).toBe(66);
});

test('per-user prediction history aggregates all-time overview, derived match results, isolation, and pagination', async () => {
  await connect();
  await ensureDemo();
  const api = request(createApp(redis));
  if (redis.status !== 'ready') await once(redis, 'ready');

  await api.get('/api/matches/demo/predictions/history').expect(401);
  const fanA = (
    await api
      .post('/api/auth/signup')
      .send({ email: 'hist-a@test.com', password: 'Localhist123!', name: 'Fan A' })
      .expect(200)
  ).body;
  const fanB = (
    await api
      .post('/api/auth/signup')
      .send({ email: 'hist-b@test.com', password: 'Localhist123!', name: 'Fan B' })
      .expect(200)
  ).body;

  await api
    .get('/api/matches/demo/predictions/history?limit=0')
    .set('Authorization', 'Bearer ' + fanA.token)
    .expect(400);

  // Create completed archives for match cycle 1 (MUM 120/5 vs DEL 100/8 -> MUM won by 20 runs)
  const a1 = innings(0);
  a1.total = 120;
  a1.wickets = 5;
  a1.legalBallCount = 120;
  a1.complete = true;
  const a2 = innings(1);
  a2.total = 100;
  a2.wickets = 8;
  a2.legalBallCount = 120;
  a2.complete = true;
  await Archive.updateOne(
    { cycleId: 1, innings: 1 },
    { $set: { data: a1, pending: false } },
    { upsert: true },
  );
  await Archive.updateOne(
    { cycleId: 1, innings: 2 },
    { $set: { data: a2, pending: false } },
    { upsert: true },
  );

  // Seed Fan A picks across cycle 1 (2 scored + 1 void) and cycle 2 (1 scored + 1 open), plus Fan B isolation pick.
  await Pick.insertMany([
    {
      matchId: 'demo',
      cycleId: 1,
      innings: 1,
      over: 1,
      userId: fanA.user.id,
      name: 'Fan A',
      bucket: '6-10',
      runs: 8,
      points: 10,
      status: 'scored',
    },
    {
      matchId: 'demo',
      cycleId: 1,
      innings: 2,
      over: 2,
      userId: fanA.user.id,
      name: 'Fan A',
      bucket: '6-10',
      runs: 12,
      points: 3,
      status: 'scored',
    },
    {
      matchId: 'demo',
      cycleId: 1,
      innings: 2,
      over: 19,
      userId: fanA.user.id,
      name: 'Fan A',
      bucket: '0-5',
      status: 'void',
    },
    {
      matchId: 'demo',
      cycleId: 2,
      innings: 1,
      over: 1,
      userId: fanA.user.id,
      name: 'Fan A',
      bucket: '0-5',
      runs: 15,
      points: 0,
      status: 'scored',
    },
    {
      matchId: 'demo',
      cycleId: 2,
      innings: 1,
      over: 2,
      userId: fanA.user.id,
      name: 'Fan A',
      bucket: '11+',
      status: 'open',
    },
    {
      matchId: 'demo',
      cycleId: 2,
      innings: 1,
      over: 1,
      userId: fanB.user.id,
      name: 'Fan B',
      bucket: '11+',
      runs: 15,
      points: 10,
      status: 'scored',
    },
  ]);

  const page1 = (
    await api
      .get('/api/matches/demo/predictions/history?limit=1')
      .set('Authorization', 'Bearer ' + fanA.token)
      .expect(200)
  ).body;
  expect(page1.overview).toEqual({
    matchesPlayed: 2,
    totalPicks: 5,
    scoredPicks: 3,
    openPicks: 1,
    voidPicks: 1,
    exactHits: 1,
    adjacentHits: 1,
    totalPoints: 13,
    bestMatchPoints: 13,
    hitRatePct: 66.7,
  });
  expect(page1.matches).toHaveLength(1);
  expect(page1.matches[0].cycleId).toBe(2);
  expect(page1.matches[0].picks).toHaveLength(2);
  expect(page1.nextCursor).toBe(2);

  const page2 = (
    await api
      .get('/api/matches/demo/predictions/history?limit=1&before=' + page1.nextCursor)
      .set('Authorization', 'Bearer ' + fanA.token)
      .expect(200)
  ).body;
  expect(page2.matches).toHaveLength(1);
  expect(page2.matches[0]).toMatchObject({
    cycleId: 1,
    status: 'completed',
    result: 'Mumbai Mavericks won by 20 runs',
    points: 13,
    exact: 1,
    adjacent: 1,
    picksCount: 3,
  });
  expect(page2.matches[0].innings1).toMatchObject({ code: 'MUM', total: 120, wickets: 5 });
  expect(page2.matches[0].innings2).toMatchObject({ code: 'DEL', total: 100, wickets: 8 });
  expect(page2.matches[0].picks[0]).toMatchObject({
    innings: 1,
    over: 1,
    bucket: '6-10',
    runs: 8,
    points: 10,
    status: 'scored',
  });
  expect(page2.nextCursor).toBeNull();

  // Fan B sees only their own prediction.
  const bHist = (
    await api
      .get('/api/matches/demo/predictions/history')
      .set('Authorization', 'Bearer ' + fanB.token)
      .expect(200)
  ).body;
  expect(bHist.overview.totalPicks).toBe(1);
  expect(bHist.overview.totalPoints).toBe(10);
});
