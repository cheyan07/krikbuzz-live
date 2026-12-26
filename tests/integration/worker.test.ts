import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { WebSocket } from 'ws';
import mongoose from 'mongoose';
import request from 'supertest';
import { connect, disconnect, newRedis } from '../../packages/database/connection.js';
import { Archive, Ball, ensureDemo, snapshot } from '../../packages/database/match.js';
import { Pick } from '../../packages/database/picks.js';
import { User } from '../../packages/database/users.js';
import { createApp } from '../../apps/api/app.js';
import { attach } from '../../apps/api/realtime.js';
import { flush, tick } from '../../apps/simulator/tick.js';
import {
  editorLeaseMs,
  recoverCommentary,
  available,
  edit,
  editBatch,
  highlights,
  deliveryFacts,
  renderLine,
} from '../../apps/worker/editor.js';
import { aiTimeoutMs } from '../../packages/shared/ai.js';
import { settle } from '../../apps/worker/settle.js';

const redis = newRedis();
const app = createApp(redis);
let server: Server;
let stop: (() => void) | undefined;

beforeAll(async () => {
  await connect();
  await ensureDemo();
  server = createServer(app);
  stop = attach(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
});

afterAll(async () => {
  vi.unstubAllGlobals();
  stop?.();
  server?.close();
  redis.disconnect();
  if (/^test_[0-9a-f]{16}$/.test(mongoose.connection.name))
    await mongoose.connection.dropDatabase();
  await disconnect();
});

test('worker commentary validation, retries, innings summary idempotency, and voiding', async () => {
  const fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);

  // Advance 10 wickets to end innings 1 early and produce Archive + Settlement(end=true).
  for (let n = 0; n < 10; n++) {
    const ball = await tick(true, { kind: 'wicket' });
    expect(ball?.seq).toBe(n + 1);
  }

  // Ungrounded commentary must fail and keep pending: true so retries can recover.
  fetchMock.mockResolvedValueOnce(Response.json({ line: '150 kph unplayable yorker!' }));
  await expect(edit('line', 1)).rejects.toThrow('Unsupported commentary');
  expect((await Ball.findOne({ seq: 1 }).lean())?.pending).toBe(true);

  // Grounded commentary succeeds and is idempotent on repeat.
  const ball1 = await Ball.findOne({ seq: 1 }).lean();
  const template = '<bowler> delivers to <batter>: <outcome>!';
  const validLine = renderLine(deliveryFacts(ball1!), template);
  expect(await edit('line', 1)).toBeUndefined();
  await Ball.updateOne({ seq: 1 }, { $set: { nextAttemptAt: 0 } });
  fetchMock.mockResolvedValueOnce(Response.json({ line: template }));
  const both = await Promise.all([edit('line', 1), edit('line', 1)]);
  expect(fetchMock).toHaveBeenCalledTimes(2);
  expect(both.filter(Boolean)).toHaveLength(1);
  expect(both.find(Boolean)).toEqual({ type: 'commentary', seq: 1, line: validLine });
  expect((await Ball.findOne({ seq: 1 }).lean())?.pending).toBe(false);
  expect(await edit('line', 1)).toBeUndefined();

  // Innings 1 summary: ungrounded rejects, grounded persists 3 highlights and is idempotent.
  const archive = await Archive.findOne({ cycleId: 1, innings: 1 }).lean();
  expect(archive?.pending).toBe(true);
  fetchMock.mockResolvedValueOnce(Response.json({ highlights: ['a', 'b', 'c'] }));
  await expect(edit('summary', 11)).rejects.toThrow('Unsupported highlights');

  await Archive.updateOne({ innings: 1 }, { $set: { nextAttemptAt: 0 } });
  for (let n = 0; n < 3; n++) {
    fetchMock.mockRejectedValueOnce(Error('down'));
    await expect(edit('line', 2)).rejects.toThrow();
    await Ball.updateOne({ seq: 2 }, { $set: { nextAttemptAt: 0 } });
  }
  expect(await edit('line', 2)).toBeUndefined();
  expect(await Ball.findOne({ seq: 2 })).toMatchObject({
    pending: false,
    exhausted: true,
    attempts: 3,
  });
  const validHighlights = highlights(archive!.data).slice(0, 3);
  fetchMock.mockResolvedValueOnce(Response.json({ highlights: validHighlights }));
  expect(await edit('summary', 11)).toEqual({
    type: 'summary',
    cycleId: 1,
    innings: 1,
    highlights: validHighlights,
  });
  expect((await Archive.findOne({ cycleId: 1, innings: 1 }).lean())?.pending).toBe(false);
  expect(await edit('summary', 11)).toBeUndefined();

  // Simulate an open prediction on an unplayed over in innings 1 -> voided on settlement.
  await Pick.create({
    matchId: 'demo',
    cycleId: 1,
    innings: 1,
    over: 5,
    userId: 'u1',
    name: 'Fan',
    bucket: '6-10',
    status: 'open',
  });
  expect(await settle()).toBe(true);
  expect(await settle()).toBe(true);
  expect(await settle()).toBe(false);
  expect((await Pick.findOne({ cycleId: 1, innings: 1, over: 5 }).lean())?.status).toBe('void');
});

test('simulator restart recovery, cycle transition replay, metrics auth, and security limits', async () => {
  // Simulator restart: ensureDemo must preserve seq, and flush recovers unpublished balls.
  const before = (await snapshot()).seq;
  await ensureDemo();
  expect((await snapshot()).seq).toBe(before);
  await flush(redis);
  expect(await Ball.countDocuments({ published: false })).toBe(0);

  // Oversized body (>12kb) rejected with 413, invalid cursor closes WS with 1008.
  await request(app)
    .post('/api/matches/demo/ask')
    .send({ question: 'a'.repeat(13000) })
    .expect(413);

  const addr = server.address();
  if (!addr || typeof addr === 'string') throw Error('No server port');
  const badWs = new WebSocket(`ws://127.0.0.1:${addr.port}/ws?matchId=demo&since=${before + 50}`);
  const [code] = (await once(badWs, 'close')) as [number];
  expect(code).toBe(1008);

  // Metrics endpoint requires admin role.
  await request(app).get('/api/metrics').expect(401);
  const { body } = await request(app)
    .post('/api/auth/signup')
    .send({ name: 'Ops', email: 'ops@test.com', password: 'OpsPassword123!' })
    .expect(200);
  await request(app)
    .get('/api/metrics')
    .set('Authorization', 'Bearer ' + body.token)
    .expect(403);
  await User.updateOne({ _id: body.user.id }, { role: 'admin' });
  const metrics = await request(app)
    .get('/api/metrics')
    .set('Authorization', 'Bearer ' + body.token)
    .expect(200);
  expect(metrics.body).toMatchObject({ latestSeq: before, mongoReady: true, redisReady: true });
});

test('missed publish, late archive and isolated channels', async () => {
  const root = '/api/matches/demo';
  const { redisNamespace, namespace, settings } = await import('../../packages/shared/config.js');
  const sub = newRedis();
  if (sub.status !== 'ready') await once(sub, 'ready');
  const other = redisNamespace(settings.MONGO_URL, 'redis://127.0.0.1:6389/8', 'test');
  expect(other).not.toBe(namespace);
  expect(other).not.toBe(redisNamespace(settings.MONGO_URL, 'redis://127.0.0.1:6389/10', 'test'));
  await sub.select(8);
  try {
    await sub.subscribe(other + ':demo:updates');
    expect(await redis.publish(namespace + ':demo:updates', '{}')).toBe(1);
    expect(await redis.publish(other + ':demo:updates', '{}')).toBe(1);
  } finally {
    sub.disconnect();
  }
  await tick(true, { kind: 'wide' });
  await tick(true, { kind: 'wide' });
  expect((await snapshot()).state.cycleId).toBe(2);
  const archive = await Archive.findOne({ cycleId: 1, innings: 2 }).lean().orFail();
  const lines = highlights(archive.data).slice(0, 3);
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json({ highlights: lines })),
  );
  await edit('summary', 12);
  const data = (
    await request(app)
      .get(root + '/snapshot')
      .expect(200)
  ).body;
  expect(data.balls.find((b: { seq: number }) => b.seq === 1).commentary).toContain('bowled');
  expect(data.summaries).toContainEqual(
    expect.objectContaining({ cycleId: 1, innings: 2, highlights: lines }),
  );
  expect(
    (
      await request(app)
        .get(root + '/archives?cycleId=1')
        .expect(200)
    ).body.summaries[1].highlights,
  ).toEqual(lines);
});

test('lost response reuses its operation, exhaustion can only recover a verified receipt', async () => {
  const mock = vi.fn();
  vi.stubGlobal('fetch', mock);
  expect(editorLeaseMs).toBeGreaterThan(aiTimeoutMs);
  expect(aiTimeoutMs).toBe(18000);
  const timeout = vi.spyOn(AbortSignal, 'timeout');
  try {
    for (let n = 0; n < 3; n++) {
      mock.mockRejectedValueOnce(new DOMException('timeout', 'TimeoutError'));
      await expect(edit('line', 3)).rejects.toThrow();
      expect(timeout).toHaveBeenCalledWith(aiTimeoutMs);
      await Ball.updateOne({ seq: 3 }, { $set: { nextAttemptAt: 0 } });
    }
    expect(await edit('line', 3)).toBeUndefined();
    const keys = mock.mock.calls.map(([, options]) => options.headers['Idempotency-Key']);
    expect(keys).toHaveLength(3);
    expect(keys[0]).toMatch(/^[a-f0-9]{64}$/);
    expect(new Set(keys).size).toBe(1);
    mock.mockResolvedValueOnce(Response.json({ line: 'Rao smashed a six!' }));
    await expect(recoverCommentary(3)).rejects.toThrow('Unsupported commentary');
    expect(await Ball.findOne({ seq: 3 }).lean()).toMatchObject({
      pending: false,
      exhausted: true,
      attempts: 3,
    });
    mock.mockResolvedValueOnce(Response.json({ line: '<bowler> to <batter>: <outcome>!' }));
    expect(await recoverCommentary(3)).toBe(true);
    expect(await recoverCommentary(3)).toBe(false);
    expect(mock).toHaveBeenCalledTimes(5);
    for (const [url, opts] of mock.mock.calls.slice(3)) {
      expect(url).toMatch(/\/receipt$/);
      expect(JSON.parse(opts.body)).toEqual({ operation: keys[0] });
    }
    expect(await Ball.findOne({ seq: 3 }).lean()).toMatchObject({
      pending: false,
      exhausted: false,
      attempts: 3,
      commentary: expect.stringContaining('bowled'),
    });
  } finally {
    timeout.mockRestore();
  }
});

test('explicit budget stop and expired final claim never requeue', async () => {
  const mock = vi.fn(async () =>
    Response.json({ detail: 'unavailable' }, { status: 503, headers: { 'X-AI-Blocked': '1' } }),
  );
  vi.stubGlobal('fetch', mock);
  await expect(edit('line', 4)).rejects.toThrow('Inference blocked');
  await Ball.updateOne({ seq: 5 }, { $set: { attempts: 3, claim: 'expired', nextAttemptAt: 0 } });
  await available();
  for (const seq of [4, 5]) {
    expect(await edit('line', seq)).toBeUndefined();
    expect(await Ball.findOne({ seq }).lean()).toMatchObject({ pending: false, exhausted: true });
  }
  expect(mock).toHaveBeenCalledTimes(1);
});

test('micro-batching validates each seq, handles partial invalid and unresolved fencing', async () => {
  const seqs: number[] = [];
  for (let n = 0; n < 4; n++) {
    const b = await tick(true, { kind: 'bat', runs: 1 });
    seqs.push(b!.seq);
  }
  const [s1, s2, s3, s4] = seqs;
  const mock = vi.fn().mockResolvedValueOnce(
    Response.json({
      results: [
        { seq: s1, status: 'ok', line: '<bowler> to <batter>: <outcome>!' },
        { seq: s2, status: 'invalid' },
        { seq: s3, status: 'unresolved' },
        { seq: s4, status: 'ok', line: 'Invented 150kph!' },
      ],
    }),
  );
  vi.stubGlobal('fetch', mock);
  const updates = await editBatch(seqs);
  expect(mock).toHaveBeenCalledTimes(1);
  expect(String(mock.mock.calls[0][0])).toMatch(/\/commentary\/batch$/);
  expect(updates).toHaveLength(1);
  expect(updates[0].seq).toBe(s1);
  expect((await Ball.findOne({ seq: s1 }).lean())?.pending).toBe(false);
  expect((await Ball.findOne({ seq: s2 }).lean())?.pending).toBe(true);
  expect((await Ball.findOne({ seq: s3 }).lean())?.exhausted).toBe(true);
  expect((await Ball.findOne({ seq: s4 }).lean())?.pending).toBe(true);
});

test('transient AI cooldown deferral preserves retry attempts and sets Retry-After backoff', async () => {
  const b = await tick(true, { kind: 'bat', runs: 2 });
  const seq = b!.seq;
  const mock = vi.fn(async () =>
    Response.json(
      { detail: 'unavailable' },
      { status: 503, headers: { 'X-AI-Deferred': '1', 'Retry-After': '45' } },
    ),
  );
  vi.stubGlobal('fetch', mock);
  const before = Date.now();
  await expect(editBatch([seq])).rejects.toThrow('Inference deferred');
  const row = await Ball.findOne({ seq }).lean();
  expect(row?.pending).toBe(true);
  expect(row?.exhausted).toBeFalsy();
  expect(row?.attempts).toBe(0);
  expect(row?.nextAttemptAt).toBeGreaterThanOrEqual(before + 44000);
  // Repeating edit() on a single item also preserves attempts when deferred.
  await Ball.updateOne({ seq }, { $set: { nextAttemptAt: 0 } });
  await expect(edit('line', seq)).rejects.toThrow('Inference deferred');
  const row2 = await Ball.findOne({ seq }).lean();
  expect(row2?.pending).toBe(true);
  expect(row2?.exhausted).toBeFalsy();
  expect(row2?.attempts).toBe(0);
});
