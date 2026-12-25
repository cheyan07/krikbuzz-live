import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { createServer, connect } from 'node:net';
import { writeFileSync, readdirSync, readFileSync } from 'node:fs';
import mongoose from 'mongoose';
import WS from 'ws';
const db = 'test_audit_' + randomBytes(6).toString('hex'),
  conns = new Set(),
  procs = [];
let drop = false;
const proxy = createServer((a) => {
  if (drop) {
    a.destroy();
    return;
  }
  const b = connect(6389, '127.0.0.1');
  a.pipe(b).pipe(a);
  for (const s of [a, b]) {
    conns.add(s);
    s.on('error', () => s.destroy());
    s.once('close', () => {
      conns.delete(s);
      a.destroy();
      b.destroy();
    });
  }
});
proxy.listen(0, '127.0.0.1');
await once(proxy, 'listening');
const ports = [4611, 4612],
  origins = ports.map((p) => 'http://127.0.0.1:' + p);
const env = {
  ...process.env,
  BIND_HOST: '127.0.0.1',
  ORIGINS: origins.join(','),
  MONGO_URL: 'mongodb://127.0.0.1:27028/' + db + '?replicaSet=rs0&directConnection=true',
  REDIS_URL: 'redis://127.0.0.1:' + proxy.address().port + '/11',
  JWT_SECRET: randomBytes(48).toString('hex'),
  AI_URL: 'http://127.0.0.1:1',
  ORIGIN: 'http://localhost:5173',
  VAPID_PUBLIC: '',
  VAPID_PRIVATE: '',
  VAPID_CONTACT: '',
};
function run(src, extras) {
  const c = spawn(process.execPath, [src], {
    env: { ...env, ...extras },
    stdio: ['ignore', src.startsWith('tests') ? 'inherit' : 'ignore', 'inherit'],
  });
  procs.push(c);
  return c;
}
const api = (i) => run('dist/apps/api/main.js', { PORT: String(ports[i]) });
const sim = () => run('dist/apps/simulator/main.js', { PORT: '4613' });
async function until(predicate, max = 40000) {
  for (let n = 0; n < max / 100; n++) {
    if (await predicate()) return;
    await wait(100);
  }
  throw Error('timeout ' + predicate);
}
const ready = (i) =>
  until(async () =>
    fetch(origins[i] + '/api/ready')
      .then((r) => r.ok)
      .catch(() => false),
  );
const balls = () => mongoose.connection.collection('balls');
const latest = async () => (await balls().findOne({}, { sort: { seq: -1 } }))?.seq ?? 0;
const log = console.log;
const peers = [];
async function open(i, from, events) {
  const ws = new WS('ws://127.0.0.1:' + ports[i] + '/ws?matchId=demo&since=' + from);
  peers.push(ws);
  ws.on('message', (m) => {
    const b = JSON.parse(m);
    events.push({ seq: b.seq, kind: b.type, delay: Date.now() - b.at });
  });
  ws.on('error', () => {});
  await once(ws, 'open');
  return ws;
}
try {
  await mongoose.connect(env.MONGO_URL);
  const a = api(0);
  api(1);
  await Promise.all([ready(0), ready(1)]);
  let simProc = sim();
  await until(async () => (await latest()) > 0);
  for (const [BALLS, RECONNECT] of [
    ['24', '0'],
    ['12', '1'],
  ]) {
    const [code] = await once(
      run('tests/load/run.mjs', { BALLS, CLIENTS: '50', RECONNECT }),
      'exit',
    );
    log('exit', code);
    assert.equal(code, 0);
    const filename = readdirSync('.local')
      .filter((s) => s.startsWith('load-50-'))
      .sort()
      .at(-1);
    const { peers: frames, result } = JSON.parse(readFileSync('.local/' + filename));
    const records = await balls()
      .find({ seq: { $gt: result.baseline, $lte: result.finish } })
      .sort({ seq: 1 })
      .toArray();
    const complete = frames.every(
      (arr) =>
        JSON.stringify(
          arr.filter((x) => x.seq > result.baseline && x.seq <= result.finish).map((x) => x.seq),
        ) === JSON.stringify(records.map((x) => x.seq)),
    );
    const deltas = frames
      .slice(RECONNECT === '1' ? 5 : 0)
      .flatMap((arr) => records.map((b) => arr.find((x) => x.seq === b.seq)?.at - b.at));
    assert.ok(complete && Math.max(...deltas) < 1000 && Math.min(...deltas) >= 0);
    log({
      filename,
      dbBalls: records.length,
      complete,
      healthyMax: Math.max(...deltas),
      healthyFrames: deltas.length,
    });
  }
  const start = await latest(),
    events = [],
    survivor = [];
  await open(0, start, events);
  await open(1, start, survivor);
  await wait(500);
  drop = true;
  for (const s of conns) s.destroy();
  await wait(8100);
  log(
    'redis network loss',
    events,
    survivor,
    'outbox',
    await balls().countDocuments({ published: false }),
  );
  assert.ok(
    events.length > 1 &&
      survivor.length > 1 &&
      (await balls().countDocuments({ published: false })) > 0,
  );
  drop = false;
  await ready(1);
  await until(async () => (await balls().countDocuments({ published: false })) === 0);
  log('outbox drained');
  a.kill();
  await wait(5900);
  api(0);
  await ready(0);
  await open(0, events.at(-1)?.seq ?? start, events);
  await wait(3100);
  const before = await latest();
  simProc.kill();
  await wait(1000);
  simProc = sim();
  await until(async () => (await latest()) >= before + 2);
  await wait(650);
  log('backend/sim restart', {
    before,
    after: await latest(),
    first: start + 1,
    length: events.length,
    identical:
      JSON.stringify(events.map((x) => x.seq)) === JSON.stringify(survivor.map((x) => x.seq)),
    ordered: events.every((e, i) => e.seq === start + i + 1 && e.kind === 'ball'),
  });
  const history = await fetch(origins[1] + '/api/matches/demo/balls?since=0').then((r) => r.json());
  log(
    'history',
    history.balls.length,
    history.balls.every((b, i) => b.seq === i + 1),
  );
  assert.ok(history.balls.every((b, i) => b.seq === i + 1));
  assert.deepEqual(
    events.map((e) => e.seq),
    survivor.map((e) => e.seq),
  );
  assert.ok(events.every((e, i) => e.seq === start + i + 1 && e.kind === 'ball'));
  writeFileSync('.local/restart.json', JSON.stringify({ events, survivor }));
} finally {
  for (const w of peers) w.terminate();
  for (const c of procs) if (c.exitCode === null && !c.killed) c.kill();
  proxy.close();
  for (const s of conns) s.destroy();
  await wait(700);
  if (mongoose.connection.name === db) await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
}
