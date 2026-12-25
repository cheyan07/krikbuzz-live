import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as wait } from 'node:timers/promises';
import { randomBytes } from 'node:crypto';
import { preview } from 'vite';
import mongoose from 'mongoose';
// ONLY for isolated end-to-end tests. No real Google Gemini requests or public listener.
const stub = createServer(async (req, res) => {
  if (
    (req.url === '/commentary' || req.url === '/summary') &&
    !/^[0-9a-f]{64}$/.test(req.headers['idempotency-key'] ?? '')
  ) {
    res.writeHead(422);
    res.end();
    return;
  }
  let raw = '';
  for await (const chunk of req) raw += chunk;
  const { facts, text, items } = JSON.parse(raw);
  const reply =
    req.url === '/moderate'
      ? { safe: text === 'Great shot!' }
      : req.url === '/intent'
        ? { intent: 'top' }
        : req.url === '/summary'
          ? { highlights: facts.slice(0, 3) }
          : req.url === '/commentary/batch'
            ? {
                results: items.map((item) => ({
                  seq: item.seq,
                  status: 'ok',
                  line: '<bowler> to <batter> — <outcome>!',
                })),
              }
            : { line: '<bowler> to <batter> — <outcome>!' };
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(reply));
});
stub.listen(0, '127.0.0.1');
await once(stub, 'listening');
const id = 'test_' + randomBytes(8).toString('hex');
const env = {
  ...process.env,
  MONGO_URL: 'mongodb://127.0.0.1:27028/' + id + '?replicaSet=rs0&directConnection=true',
  REDIS_URL: 'redis://127.0.0.1:6389/12',
  JWT_SECRET: randomBytes(48).toString('hex'),
  AI_URL: 'http://127.0.0.1:' + stub.address().port,
  PORT: '4100',
  ORIGIN: 'http://localhost:5173',
  PWA: '1',
  E2E_AI: 'stub',
  VAPID_PUBLIC: '',
  VAPID_PRIVATE: '',
  VAPID_CONTACT: '',
  QUEUE_NAME: 'krik-' + id,
};
const children = [];
let server;
try {
  for (const app of ['api', 'simulator', 'worker']) {
    const child = spawn(process.execPath, ['dist/apps/' + app + '/main.js'], {
      env,
      stdio: ['ignore', 'ignore', 'inherit'],
    });
    children.push(child);
  }
  server = await preview({
    root: 'apps/web',
    preview: { host: 'localhost', port: 5173, strictPort: true },
  });
  await mongoose.connect(env.MONGO_URL);
  for (let n = 0; n < 60; n++) {
    if (children.some((c) => c.exitCode !== null)) throw Error('Service exited');
    if (await mongoose.connection.collection('balls').findOne({ pending: false })) break;
    await wait(500);
  }
  if (!(await mongoose.connection.collection('balls').findOne({ pending: false })))
    throw Error('Worker failed to apply grounded commentary');
  const browser = spawn(process.execPath, ['tests/e2e/browser.mjs'], { env, stdio: 'inherit' });
  const [code] = await once(browser, 'exit');
  process.exitCode = code ?? 1;
} finally {
  for (const child of children) child.kill();
  server?.httpServer.close();
  stub.close();
  if (mongoose.connection.name === id) await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
}
