import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { get } from 'node:https';
import { mkdtempSync, writeFileSync, unlinkSync, rmdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import assert from 'node:assert/strict';
const net = 'krik-check-' + randomBytes(6).toString('hex'),
  tmp = mkdtempSync(join(tmpdir(), net));
const ids = new Set();
function docker(...args) {
  return execFileSync('docker', args, { encoding: 'utf8', timeout: 40000 }).trim();
}
function start(...args) {
  const id = docker(
    'run',
    '-d',
    '--network',
    net,
    '--pull',
    'never',
    ...args,
    'nginx:stable-alpine',
  );
  assert.match(id, /^[0-9a-f]{64}$/);
  ids.add(id);
  return id;
}
function stop(id) {
  if (ids.has(id)) {
    docker('rm', '-fv', id);
    ids.delete(id);
  }
}
const file = ':/etc/nginx/conf.d/default.conf:ro';
function backend(label) {
  const conf = join(tmp, label + '.conf');
  writeFileSync(
    conf,
    'server { listen 4100; location /api/ { return 200 "' +
      label +
      '|$http_x_forwarded_for"; } location /ws { add_header Upgrade websocket always; return 101; } }',
  );
  return start('--network-alias', 'api1', '--network-alias', 'api2', '-v', conf + file);
}
const ip = (id) =>
  docker('inspect', '-f', '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}', id);
let port;
function probe(path) {
  return new Promise((ok, reject) => {
    const req = get(
      {
        hostname: '127.0.0.1',
        port,
        path,
        rejectUnauthorized: false,
        agent: false,
        headers: {
          'x-forwarded-for': '203.0.113.77',
          ...(path === '/ws' ? { Upgrade: 'websocket', Connection: 'Upgrade' } : {}),
        },
      },
      (res) => {
        let body = '';
        res.on('data', (c) => (body += c));
        res.on('end', () => ok({ code: res.statusCode, body }));
      },
    );
    req.on('upgrade', (res, socket) => {
      socket.destroy();
      ok({ code: res.statusCode });
    });
    req.on('error', reject);
    req.setTimeout(4000, () => req.destroy());
  });
}
docker('network', 'create', net);
try {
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
    ],
    { cwd: tmp, stdio: 'ignore' },
  );
  const original = backend('first');
  const edge = start(
    '-p',
    '127.0.0.1::443',
    '-v',
    tmp + ':/certs:ro',
    '-v',
    resolve('infrastructure/nginx/default.conf') + file,
  );
  port = Number(docker('port', edge, '443/tcp').split(':').at(-1));
  docker('exec', edge, 'nginx', '-t');
  async function check(label) {
    for (let n = 0; n < 25; n++) {
      const r = await probe('/api/health').catch(() => null);
      if (r?.body?.startsWith(label + '|')) {
        assert.equal(r.code, 200);
        assert.ok(!r.body.includes('203.0.113.77'));
        assert.equal((await probe('/ws')).code, 101);
        return;
      }
      await wait(500);
    }
    throw Error('DNS replacement or TLS proxy failed');
  }
  await check('first');
  const old = ip(original);
  stop(original);
  start();
  const replacement = backend('second');
  assert.notEqual(ip(replacement), old);
  await check('second');
  assert.equal((await probe('/assets/missing.js')).code, 404);
  console.log('TLS, forwarded address, upgrade, asset 404 and changed upstream IP passed');
} finally {
  for (const id of ids) stop(id);
  docker('network', 'rm', net);
  for (const name of ['privkey.pem', 'fullchain.pem', 'first.conf', 'second.conf'])
    if (existsSync(join(tmp, name))) unlinkSync(join(tmp, name));
  rmdirSync(tmp);
}
