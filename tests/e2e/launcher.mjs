// Run the documented launcher through Node IPC so Windows can also shut down the child processes.
import { fork } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as wait } from 'node:timers/promises';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import WebSocket from 'ws';
const db = 'test_' + randomBytes(8).toString('hex');
const env = {
  ...process.env,
  MONGO_URL: 'mongodb://127.0.0.1:27028/' + db + '?replicaSet=rs0&directConnection=true',
  REDIS_URL: 'redis://127.0.0.1:6389/10',
  REDIS_NAMESPACE: 'launcher',
  JWT_SECRET: randomBytes(48).toString('hex'),
  ORIGIN: 'http://localhost:5173',
  PORT: '4100',
  AI_URL: 'http://127.0.0.1:1',
  VAPID_PUBLIC: '',
  VAPID_CONTACT: '',
  VAPID_PRIVATE: '',
};
const origin = 'http://127.0.0.1:4100';
const root = '/api/matches/demo';
let child, ws;
async function call(path, status = 200, body, token, host = origin) {
  const r = await fetch(host + path, {
    method: body ? 'POST' : 'GET',
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: 'Bearer ' + token } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(12000),
  });
  assert.equal(r.status, status, path);
  return r.json();
}
try {
  await mongoose.connect(env.MONGO_URL, { serverSelectionTimeoutMS: 4000 });
  child = fork('infrastructure/scripts/local.mjs', ['--worker', '--web'], {
    env,
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  });
  for (let i = 0; i < 100; i++) {
    assert.equal(child.exitCode, null);
    const ready = await mongoose.connection.collection('balls').findOne({ attempts: { $gte: 1 } });
    if (
      ready &&
      (
        await Promise.all(
          ['http://localhost:5173/', origin + '/api/ready', 'http://127.0.0.1:4101/api/ready'].map(
            (url) =>
              fetch(url)
                .then((r) => r.ok)
                .catch(() => false),
          ),
        )
      ).every(Boolean)
    )
      break;
    await wait(500);
  }
  assert.ok(
    await mongoose.connection.collection('balls').findOne({ pending: true, attempts: { $gte: 1 } }),
  );
  const html = await fetch('http://localhost:5173/');
  assert.equal(html.status, 200);
  assert.match(await html.text(), /Krikbuzz Live/);
  assert.deepEqual(await call('/api/health'), { status: 'ok' });
  assert.equal((await call('/api/matches')).matches[0].id, 'demo');
  const fan = {
    name: 'Probe',
    email: 'probe@example.test',
    password: randomBytes(16).toString('hex'),
  };
  const registered = await call('/api/auth/signup', 200, { ...fan, role: 'admin' });
  assert.equal(registered.user.role, 'fan');
  assert.deepEqual(Object.keys(registered).sort(), ['token', 'user']);
  const { token, user } = await call(
    '/api/auth/login',
    200,
    { email: fan.email, password: fan.password },
    undefined,
    'http://127.0.0.1:4101',
  );
  assert.equal(user.id, registered.user.id);
  await call(root + '/simulate', 401, {});
  await call(root + '/simulate', 403, {}, token);
  await call(root + '/chat', 422, { text: 'idiot' }, token);
  await call(root + '/chat', 503, { text: 'Clean fan chat' }, token);
  const { answer } = await call(root + '/ask', 200, {
    question: 'What is the score of the football game?',
  });
  assert.match(answer, /can't answer/);
  const current = await call(root + '/snapshot');
  await call(
    root + '/predictions',
    200,
    { innings: current.window.innings, over: current.window.over, bucket: '6-10' },
    token,
  );
  assert.ok(Array.isArray((await call(root + '/leaderboard')).leaderboard));
  ws = new WebSocket('ws://127.0.0.1:4101/ws?matchId=demo&since=' + current.seq);
  const next = once(ws, 'message', { signal: AbortSignal.timeout(12000) });
  await mongoose.connection
    .collection('users')
    .updateOne({ _id: new mongoose.Types.ObjectId(user.id) }, { $set: { role: 'admin' } });
  await call(root + '/simulate', 200, {}, token);
  const ball = JSON.parse((await next)[0].toString());
  assert.equal(ball.type, 'ball');
  assert.equal(ball.seq, current.seq + 1);
  const history = await call(root + '/balls?since=' + current.seq);
  assert.equal(history.balls[0].seq, ball.seq);
  assert.ok(!('claim' in history.balls[0]));
  console.log(
    'Combined launcher HTML 200, mounted contracts, provider outage and two API instances passed',
  );
} finally {
  ws?.terminate();
  if (child?.connected) {
    const done = once(child, 'exit');
    child.disconnect();
    await done;
  }
  if (mongoose.connection.name === db) await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
}
