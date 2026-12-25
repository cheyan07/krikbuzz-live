import WebSocket from 'ws';
import { once } from 'node:events';
import { setTimeout as wait } from 'node:timers/promises';
import { writeFileSync, mkdirSync } from 'node:fs';
const origins = (process.env.ORIGINS || 'http://127.0.0.1:4100,http://127.0.0.1:4101').split(',');
const clients = Number(process.env.CLIENTS || 50),
  count = Number(process.env.BALLS || 24);
const reconnect = process.env.RECONNECT === '1';
const root = origins[0] + '/api/matches/demo';
async function read(path) {
  const r = await fetch(root + path, { signal: AbortSignal.timeout(8000) });
  if (!r.ok) throw Error(String(r.status));
  return r.json();
}
const { seq: start } = await read('/snapshot');
let errors = 0;
const peers = Array.from({ length: clients }, () => ({ socket: null, seen: [] }));
async function join(peer, index) {
  const origin = origins[index % origins.length].replace(/^http/, 'ws');
  const ws = new WebSocket(origin + '/ws?matchId=demo&since=' + (peer.seen.at(-1)?.seq ?? start), {
    handshakeTimeout: 6000,
  });
  peer.socket = ws;
  ws.on('message', (msg) => {
    const at = Date.now();
    const { seq, type } = JSON.parse(msg.toString());
    if (type !== 'ball') errors++;
    peer.seen.push({ seq, at, bytes: msg.length });
  });
  ws.on('error', () => errors++);
  await once(ws, 'open').catch(() => {
    errors++;
  });
}
await Promise.all(peers.map(join));
const baseline = (await read('/snapshot')).seq;
const finish = baseline + count;
const deadline = Date.now() + count * 3500 + 8000;
let cut = false,
  rejoined = false;
while (Date.now() < deadline) {
  const last = peers.at(-1).seen.at(-1)?.seq ?? 0;
  if (reconnect && !cut && last >= baseline + 3) {
    cut = true;
    for (const p of peers.slice(0, 5)) p.socket.terminate();
  }
  if (reconnect && cut && !rejoined && last >= baseline + 7) {
    await Promise.all(peers.slice(0, 5).map((p, i) => join(p, i + 1)));
    rejoined = true;
  }
  if (peers.every((p) => p.seen.at(-1)?.seq >= finish)) break;
  await wait(80);
}
await wait(250);
const { balls } = await read('/balls?since=' + start);
const expected = balls.filter((b) => b.seq <= finish);
if (expected.length !== finish - start || expected.some((b, i) => b.seq !== start + i + 1))
  errors++;
let badClients = 0,
  missing = 0,
  duplicate = 0,
  unordered = 0;
const healthy = [],
  times = [],
  sizes = [];
for (const [index, peer] of peers.entries()) {
  peer.socket.terminate();
  const seen = peer.seen.filter((x) => x.seq <= finish);
  const unique = new Set(seen.map((x) => x.seq));
  duplicate += seen.length - unique.size;
  missing += expected.filter((b) => !unique.has(b.seq)).length;
  unordered += seen.filter((x, i) => i && x.seq < seen[i - 1].seq).length;
  if (seen.length !== finish - start || seen.some((x, i) => x.seq !== start + i + 1)) badClients++;
  for (const x of seen)
    if (x.seq > baseline && expected[x.seq - start - 1]) {
      times.push(x.at - expected[x.seq - start - 1].at);
      if (!reconnect || index >= 5) healthy.push(times.at(-1));
      sizes.push(x.bytes);
    }
}
times.sort((a, b) => a - b);
const p = (q) => times[Math.ceil(times.length * q) - 1];
const maxInterval = Math.max(...expected.slice(1).map((b, i) => b.at - expected[i].at));
const result = {
  clients,
  count,
  start,
  baseline,
  finish,
  reconnect,
  rejoined,
  errors,
  badClients,
  missing,
  duplicate,
  unordered,
  healthyObservations: healthy.length,
  healthyMax: Math.max(...healthy),
  healthyMin: Math.min(...healthy),
  observations: times.length,
  p50: p(0.5),
  p95: p(0.95),
  p99: p(0.99),
  max: p(1),
  min: times[0],
  maxInterval,
  meanBytes: Math.round(sizes.reduce((a, b) => a + b, 0) / sizes.length),
};
console.log(result);
mkdirSync('.local', { recursive: true });
writeFileSync(
  '.local/load-' + clients + '-' + Date.now() + '.json',
  JSON.stringify({ result, peers: peers.map((p) => p.seen), expected }),
);
if (
  errors ||
  badClients ||
  missing ||
  unordered ||
  duplicate ||
  maxInterval > 3000 ||
  times.length !== count * clients ||
  (reconnect && !rejoined) ||
  healthy.length !== count * (clients - (reconnect ? 5 : 0)) ||
  !healthy.length ||
  result.healthyMax >= 1000 ||
  times[0] < 0
)
  process.exitCode = 1;
