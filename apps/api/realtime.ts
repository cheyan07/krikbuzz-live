import { namespace } from '../../packages/shared/config.js';
import type { Server } from 'node:http';
import { WebSocketServer, WebSocket } from 'ws';
import { setTimeout as wait } from 'node:timers/promises';
import { sequence } from '../../packages/contracts/index.js';
import { newRedis } from '../../packages/database/connection.js';
import {
  Ball,
  matchId,
  Match,
  publicFields,
  type BallData,
} from '../../packages/database/match.js';
import { log, report, settings } from '../../packages/shared/config.js';

type Peer = { socket: WebSocket; last: number; busy: boolean; alive: boolean; updates: boolean };
export type RealtimeStats = { connections: number; head: number };
export function attach(server: Server) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 1024, perMessageDeflate: false });
  const sub = newRedis();
  const peers = new Set<Peer>();
  let head = 0,
    checking = false,
    dirty = false,
    stopped = false;
  const encode = (row: BallData) => JSON.stringify({ type: 'ball', ...row });
  async function send(p: Peer, seq: number, data: string) {
    const start = Date.now();
    while (p.socket.bufferedAmount > 256 * 1024) {
      if (Date.now() - start > 5000) throw Error('Slow socket');
      await wait(20);
    }
    if (p.socket.readyState !== WebSocket.OPEN) return;
    if (seq !== p.last + 1) throw Error('Sequence gap');
    p.socket.send(data);
    p.last = seq;
  }
  // The high-water number is the buffer. All corresponding bytes already exist durably.
  // Only one drain can own a peer. Re-check head without yielding before returning to live.
  async function drain(p: Peer) {
    if (p.busy) return;
    p.busy = true;
    const start = Date.now(),
      from = p.last;
    try {
      while (p.last < head && peers.has(p)) {
        const through = head;
        const rows = await Ball.find({ matchId, seq: { $gt: p.last, $lte: through } })
          .sort({ seq: 1 })
          .limit(128)
          .select(publicFields)
          .lean();
        if (!rows.length) throw Error('Missing sequence');
        for (const row of rows) {
          if (!peers.has(p)) return;
          await send(p, row.seq, encode(row));
        }
      }
      if (p.last > from + 1) log.info({ from, to: p.last, ms: Date.now() - start }, 'replay');
    } catch (error) {
      report(error);
      p.socket.terminate();
    } finally {
      p.busy = false;
    }
  }
  async function reconcile() {
    if (stopped) return;
    if (checking) {
      dirty = true;
      return;
    }
    checking = true;
    try {
      do {
        dirty = false;
        const latest = await Ball.findOne({ matchId })
          .sort({ seq: -1 })
          .select(publicFields)
          .lean();
        if (!latest || latest.seq <= head) continue;
        head = latest.seq;
        const data = encode(latest);
        for (const p of peers) {
          if (p.busy || p.last >= head) continue;
          if (
            p.last + 1 === head &&
            p.socket.readyState === WebSocket.OPEN &&
            p.socket.bufferedAmount < 262144
          ) {
            p.socket.send(data);
            p.last = head;
          } else void drain(p);
        }
        log.info(
          {
            head,
            clients: peers.size,
            latency: Date.now() - latest.at,
            instance: server.address(),
          },
          'fanout',
        );
      } while (dirty && !stopped);
    } catch (error) {
      report(error);
    } finally {
      checking = false;
    }
  }
  sub.on('ready', () => {
    void sub.subscribe(namespace + ':demo:balls', namespace + ':demo:updates').catch(report);
  });
  sub.on('message', (channel, data) => {
    if (channel.endsWith(':balls')) void reconcile();
    else
      for (const p of peers)
        if (
          p.updates &&
          !p.busy &&
          p.socket.bufferedAmount < 262144 &&
          p.socket.readyState === WebSocket.OPEN
        )
          p.socket.send(data);
  });
  const poll = setInterval(() => void reconcile(), 350);
  const heartbeat = setInterval(() => {
    for (const p of peers) {
      if (!p.alive) {
        p.socket.terminate();
        continue;
      }
      p.alive = false;
      p.socket.ping();
    }
  }, 20000);
  let reading: Promise<{ seq: number }> | undefined;
  function highWater() {
    return (reading ??= Match.findOne({ matchId })
      .select('seq')
      .lean()
      .orFail()
      .exec()
      .finally(() => {
        reading = undefined;
      }));
  }
  server.on('upgrade', (req, socket, buf) => {
    socket.on('error', () => socket.destroy());
    let url: URL;
    try {
      url = new URL(req.url ?? '', 'http://localhost');
    } catch {
      return socket.destroy();
    }
    const since = sequence.safeParse(url.searchParams.get('since') ?? '0');
    if (
      url.pathname !== '/ws' ||
      url.searchParams.get('matchId') !== matchId ||
      !since.success ||
      (req.headers.origin && req.headers.origin !== settings.ORIGIN)
    ) {
      return socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    }
    wss.handleUpgrade(req, socket, buf, (ws) => {
      const p = {
        socket: ws,
        last: since.data,
        busy: true,
        alive: true,
        updates: url.searchParams.get('updates') === '1',
      };
      peers.add(p);
      ws.on('pong', () => {
        p.alive = true;
      });
      ws.on('error', () => ws.terminate());
      ws.once('close', () => peers.delete(p));
      ws.on('message', () => ws.close(1008, 'Read only'));
      void highWater()
        .then(async (row) => {
          if (p.last > row.seq)
            row = await Match.findOne({ matchId }).select('seq').lean().orFail();
          if (p.last > row.seq) {
            ws.close(1008, 'Invalid cursor');
            return;
          }
          const advanced = row.seq > head;
          head = Math.max(row.seq, head);
          p.busy = false;
          // A new handshake can advance the shared high-water before the next poll.
          if (advanced) {
            for (const other of peers) if (!other.busy && other.last < head) void drain(other);
          } else if (p.last < head) void drain(p);
        })
        .catch((error) => {
          report(error);
          ws.terminate();
        });
    });
  });
  return Object.assign(
    () => {
      stopped = true;
      clearInterval(heartbeat);
      clearInterval(poll);
      sub.disconnect();
      for (const p of peers) p.socket.terminate();
      wss.close();
    },
    { stats: (): RealtimeStats => ({ connections: peers.size, head }) },
  );
}
