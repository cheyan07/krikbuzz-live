import { createServer } from 'node:http';
import { once } from 'node:events';
import { WebSocketServer } from 'ws';
import { spawn } from 'node:child_process';
const rows = [];
let reads = 0;
let next = 0;
const server = createServer((req, res) => {
  res.setHeader('Content-Type', 'application/json');
  if (req.url.endsWith('/snapshot')) {
    res.end(JSON.stringify({ seq: 0 }));
    if (++reads === 2) setTimeout(step, 200);
  } else res.end(JSON.stringify({ balls: rows }));
});
const wss = new WebSocketServer({ server });
wss.on('connection', (ws, req) => {
  ws.n = next++;
  const since = Number(new URL(req.url, 'http://localhost').searchParams.get('since'));
  for (const b of rows.filter((b) => b.seq > since)) ws.send(JSON.stringify(b));
});
function step() {
  const ball = { seq: rows.length + 1, type: 'ball', at: Date.now() };
  rows.push(ball);
  for (const ws of wss.clients) {
    if (ws.n === 5 && ball.seq === 8) {
      setTimeout(() => {
        console.log('delaying healthy client 6, seq 8, ms', Date.now() - ball.at);
        ws.send(JSON.stringify(ball));
      }, 1300);
    } else ws.send(JSON.stringify(ball));
  }
  if (rows.length < 9) setTimeout(step, ball.seq === 8 ? 1600 : 330);
}
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const port = server.address().port;
const child = spawn(process.execPath, ['tests/load/run.mjs'], {
  stdio: 'inherit',
  env: {
    ...process.env,
    ORIGINS: 'http://127.0.0.1:' + port,
    RECONNECT: '1',
    CLIENTS: '6',
    BALLS: '9',
  },
});
const [code] = await once(child, 'exit');
console.log('synthetic reconnect harness exit', code);
wss.close();
server.close();
if (code !== 1) throw Error('Delayed healthy peer incorrectly accepted');
