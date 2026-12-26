// Run after npm run build. Uses the local Python environment and mocked Gemini providers.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { mkdtempSync, unlinkSync, rmdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';

const db = 'test_' + randomBytes(8).toString('hex');
const dir = mkdtempSync(join(tmpdir(), 'krik-ai-test-'));
const ledger = join(dir, 'ledger.sqlite3');
const python = process.platform === 'win32' ? '.venv/Scripts/python.exe' : '.venv/bin/python';
const service = spawn(
  python,
  [
    '-u',
    '-c',
    `
import json, socket, httpx, uvicorn, commentary as cmt, main, providers
def forbidden(*args, **kwargs):
    raise AssertionError('No live network calls permitted')
httpx.Client = forbidden
class FakeGemma:
    def generate(self, system_text, instruction, payload, max_output_tokens, request_id, *, batch=False):
        if batch:
            rows = payload['b']
            assert isinstance(rows, list) and all(isinstance(r, list) and len(r) == 2 and type(r[0]) is int and isinstance(r[1], str) for r in rows)
            assert [r[0] for r in rows] == list(range(1, len(rows) + 1))
            return json.dumps({'b': [[r[0], 'now', 'bowler_bowls', 'none', 'none'] for r in rows]}), providers.Usage(80, 30, 5)
        assert set(payload) == {'outcome'}
        return json.dumps({
            'opener': 'none',
            'framing': 'batter_faces',
            'bridge': 'none',
            'score_style': 'score',
            'separator': 'ignored_bad_value',
            'metadata': 'ignored',
        }), providers.Usage(20, 10, 0)
class FakeDecision:
    def decide(self, input_text, questions, request_id):
        raise AssertionError('Unexpected decision call')
main.gemma_provider = FakeGemma()
main.decision_provider = FakeDecision()
sock = socket.socket()
sock.bind(('127.0.0.1', 0))
sock.listen()
print(sock.getsockname()[1])
uvicorn.Server(uvicorn.Config(main.app, access_log=False, log_level='error')).run(sockets=[sock])
`,
  ],
  {
    cwd: 'apps/ai-service',
    env: {
      ...process.env,
      AI_LEDGER: ledger,
      GEMINI_API_KEY: 'mock-key-never-sent',
      GEMINI_GENERATION_MODEL: 'gemini-3.1-flash-lite',
      GEMINI_DECISION_MODEL: 'gemini-decision-2',
      GEMMA_RPM_LIMIT: '10',
      GEMMA_INPUT_TPM_LIMIT: '150000',
      GEMMA_RPD_LIMIT: '450',
      DECISION_RPM_LIMIT: '160',
      DECISION_INPUT_TPM_LIMIT: '40000',
      DECISION_RPD_LIMIT: '8000',
      AI_ENABLED: '1',
      AI_MAX_REQUESTS: '2',
      AI_MAX_TOKENS: '5000',
    },
    stdio: ['ignore', 'pipe', 'inherit'],
  },
);
try {
  const lines = createInterface({ input: service.stdout });
  const [port] = await Promise.race([
    once(lines, 'line', { signal: AbortSignal.timeout(30000) }),
    once(service, 'exit').then(() => {
      throw Error('Test service exited');
    }),
  ]);
  lines.close();
  assert.match(port, /^\d+$/);
  const base = 'http://127.0.0.1:' + port;
  Object.assign(process.env, {
    MONGO_URL: 'mongodb://127.0.0.1:27028/' + db + '?replicaSet=rs0&directConnection=true',
    REDIS_URL: 'redis://127.0.0.1:6389/14',
    PORT: '4100',
    JWT_SECRET: randomBytes(48).toString('hex'),
    ORIGIN: 'http://localhost:5173',
    AI_URL: base,
  });
  const { connect } = await import('../../dist/packages/database/connection.js');
  const { Ball, ensureDemo } = await import('../../dist/packages/database/match.js');
  const { tick } = await import('../../dist/apps/simulator/tick.js');
  const { edit, editBatch, recoverCommentary } = await import('../../dist/apps/worker/editor.js');
  await connect();
  await ensureDemo();

  // 1. Single delivery commentary, replay, and receipt-only recovery (1 provider request total).
  await tick(true, { kind: 'bat', runs: 1 });
  const update = await edit('line', 1);
  assert.equal(update.line, 'Arjun Rao faces Raj Kumar - a single. Score: 1/0.');
  await Ball.updateOne(
    { seq: 1 },
    { $unset: { commentary: 1 }, $set: { pending: true, nextAttemptAt: 0 } },
  );
  assert.deepEqual(await edit('line', 1), update);
  await Ball.updateOne(
    { seq: 1 },
    { $unset: { commentary: 1 }, $set: { pending: false, exhausted: true, attempts: 3 } },
  );
  assert.equal(await recoverCommentary(1), true);
  assert.equal((await Ball.findOne({ seq: 1 })).commentary, update.line);

  // 2. Micro-batch of 4 persisted balls uses 1 provider request total (total requests = 2).
  for (let n = 0; n < 4; n++) await tick(true, { kind: 'bat', runs: 1 });
  const batchUpdates = await editBatch([2, 3, 4, 5]);
  assert.equal(batchUpdates.length, 4);
  for (const seq of [2, 3, 4, 5]) {
    const row = await Ball.findOne({ seq }).lean();
    assert.equal(row.pending, false);
    assert.ok(row.commentary && row.commentary.length > 0);
  }

  // 3. Third provider attempt hits AI_MAX_REQUESTS=2 hard cap and stops immediately.
  await tick(true, { kind: 'bat', runs: 2 });
  await assert.rejects(edit('line', 6), /Inference blocked/);
  assert.equal((await Ball.findOne({ seq: 6 })).exhausted, true);

  const health = await fetch(base + '/health').then((r) => r.json());
  assert.equal(health.provider, 'google-gemini');
  assert.equal(health.api_key_configured, true);
  assert.ok(
    !('GEMINI_API_KEY' in health) && !JSON.stringify(health).includes('mock-key-never-sent'),
  );
  assert.equal(health.usage.requests, 2);
  assert.equal(health.usage.pending, 0);
  console.log(
    'Real Node to FastAPI (Gemini mock), single replay, recovery, 4-ball micro-batch and budget cutoff passed',
  );
} finally {
  if (service.exitCode === null) {
    const done = once(service, 'exit');
    service.kill();
    await done;
  }
  if (mongoose.connection.name === db) await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
  if (existsSync(ledger)) unlinkSync(ledger);
  rmdirSync(dir);
}
