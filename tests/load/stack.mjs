import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, existsSync, unlinkSync, rmdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const id = 'kriktest' + randomBytes(8).toString('hex');
const dir = mkdtempSync(join(tmpdir(), id));
const file = join(dir, 'test.yml');
const env = {
  ...process.env,
  JWT_SECRET: randomBytes(48).toString('hex'),
  ORIGIN: 'https://127.0.0.1',
  TLS_DIR: dir.replaceAll('\\', '/'),
  VAPID_PRIVATE: '',
  VAPID_CONTACT: '',
  VAPID_PUBLIC: '',
  GEMINI_API_KEY: '',
  AI_ENABLED: '0',
  AI_MAX_REQUESTS: '0',
  AI_MAX_TOKENS: '0',
};
// Validate repository defaults, not inherited developer/production model overrides.
for (const key of [
  'GEMINI_GENERATION_MODEL',
  'GEMINI_DECISION_MODEL',
  'GEMMA_RPM_LIMIT',
  'GEMMA_INPUT_TPM_LIMIT',
  'GEMMA_RPD_LIMIT',
  'DECISION_RPM_LIMIT',
  'DECISION_INPUT_TPM_LIMIT',
  'DECISION_RPD_LIMIT',
]) {
  delete env[key];
}
const compose = (...args) =>
  execFileSync(
    'docker',
    [
      'compose',
      '--env-file',
      join(dir, 'empty.env'),
      '-p',
      id,
      '-f',
      'compose.production.yml',
      '-f',
      file,
      ...args,
    ],
    { env, encoding: 'utf8', timeout: 175000, stdio: ['ignore', 'pipe', 'inherit'] },
  ).trim();
let created = false;
try {
  writeFileSync(join(dir, 'empty.env'), '');
  writeFileSync(
    file,
    `services:
  api1: { image: krikbuzz-production-api1 }
  api2: { image: krikbuzz-production-api1 }
  simulator: { image: krikbuzz-production-api1 }
  worker: { image: krikbuzz-production-api1 }
  ai: { image: krikbuzz-production-ai }
  edge:
    image: krikbuzz-production-edge
    ports: !override ['127.0.0.1::443']
`,
  );
  const openssl =
    process.platform === 'win32' ? 'C:/Program Files/Git/usr/bin/openssl.exe' : 'openssl';
  execFileSync(
    openssl,
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-keyout',
      'privkey.pem',
      '-out',
      'fullchain.pem',
      '-days',
      '1',
      '-subj',
      '/CN=localhost',
      '-addext',
      'subjectAltName=IP:127.0.0.1',
    ],
    { cwd: dir, stdio: 'ignore' },
  );
  const spec = JSON.parse(compose('config', '--format', 'json'));
  assert.equal(spec.name, id);
  for (const [name, s] of Object.entries(spec.services)) {
    if (name === 'edge') {
      assert.equal(s.ports.length, 1);
      assert.equal(s.ports[0].host_ip, '127.0.0.1');
    } else assert.ok(!s.ports);
    const keys = Object.keys(s.environment ?? {});
    assert.equal(keys.includes('JWT_SECRET'), ['api1', 'api2'].includes(name));
    assert.equal(keys.includes('VAPID_PRIVATE'), name === 'worker');
    assert.equal(keys.includes('GEMINI_API_KEY'), name === 'ai');
    assert.deepEqual(
      keys.filter((k) => k.startsWith('AWS_') || k.startsWith('BEDROCK_')),
      [],
    );
    if (name === 'ai') {
      assert.equal(s.environment.GEMINI_GENERATION_MODEL, 'gemini-3.1-flash-lite');
      assert.equal(s.environment.GEMINI_DECISION_MODEL, 'gemini-decision-2');
      assert.equal(s.environment.GEMMA_RPM_LIMIT, '10');
      assert.equal(s.environment.GEMMA_INPUT_TPM_LIMIT, '150000');
      assert.equal(s.environment.GEMMA_RPD_LIMIT, '450');
      assert.equal(s.environment.DECISION_RPM_LIMIT, '160');
      assert.equal(s.environment.DECISION_INPUT_TPM_LIMIT, '40000');
      assert.equal(s.environment.DECISION_RPD_LIMIT, '8000');
    }
  }
  assert.ok(spec.networks.storage.internal);
  assert.equal(spec.services.ai.environment.AI_ENABLED, '0');
  console.log('Loopback-only ephemeral stack, restricted service environments');
  created = true;
  compose('up', '--no-build', '--pull', 'never', '-d', '--wait', '--wait-timeout', '130');
  const host = compose('port', 'edge', '443');
  assert.match(host, /^127\.0\.0\.1:\d+$/);
  const check = compose(
    'exec',
    '-T',
    'ai',
    '/app/.venv/bin/python',
    '-c',
    'import budget; h=budget.health(); print(h["provider"], h["enabled"])',
  );
  assert.equal(check, 'google-gemini False');
  for (const [BALLS, RECONNECT] of [
    ['24', '0'],
    ['12', '1'],
  ]) {
    execFileSync(process.execPath, ['tests/load/run.mjs'], {
      stdio: 'inherit',
      timeout: 120000,
      env: {
        ...process.env,
        ORIGINS: 'https://' + host,
        BALLS,
        CLIENTS: '50',
        RECONNECT,
        NODE_EXTRA_CA_CERTS: join(dir, 'fullchain.pem'),
      },
    });
  }
} finally {
  try {
    if (created) compose('down', '--volumes', '--timeout', '5');
  } finally {
    for (const name of ['privkey.pem', 'fullchain.pem', 'test.yml', 'empty.env'])
      if (existsSync(join(dir, name))) unlinkSync(join(dir, name));
    rmdirSync(dir);
  }
}
