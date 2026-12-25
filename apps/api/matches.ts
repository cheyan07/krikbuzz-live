import type { Express } from 'express';
import { once } from 'node:events';
import type { Redis } from 'ioredis';
import mongoose from 'mongoose';
import { sequence } from '../../packages/contracts/index.js';
import { teams, windowFor } from '../../packages/cricket-engine/index.js';
import { Archive, Ball, matchId, publicFields, snapshot } from '../../packages/database/match.js';
import { report } from '../../packages/shared/config.js';
import { flush, tick } from '../simulator/tick.js';
import { admin, protect } from './auth.js';
import { HttpError } from './http.js';
import type { RealtimeStats } from './realtime.js';
export function matchRoutes(app: Express, redis: Redis, getRealtime?: () => RealtimeStats) {
  app.get('/api/matches', async (_req, res) => {
    const { state, seq } = await snapshot();
    res.json({ matches: [{ id: matchId, teams, state, seq, window: windowFor(state) }] });
  });
  app.get('/api/metrics', protect, admin, async (_req, res) => {
    const [
      latest,
      pendingCommentary,
      pendingSummaries,
      pendingPush,
      exhaustedCommentary,
      exhaustedSummaries,
      redisOk,
    ] = await Promise.all([
      Ball.findOne({ matchId }).sort({ seq: -1 }).select('seq at').lean(),
      Ball.countDocuments({ pending: true }),
      Archive.countDocuments({ pending: true }),
      Ball.countDocuments({ pushPending: true }),
      Ball.countDocuments({ exhausted: true }),
      Archive.countDocuments({ exhausted: true }),
      redis
        .ping()
        .then((r) => r === 'PONG')
        .catch(() => false),
    ]);
    const rt = getRealtime?.() ?? { connections: 0, head: 0 };
    res.json({
      connections: rt.connections,
      head: rt.head,
      latestSeq: latest?.seq ?? 0,
      lastBallAt: latest?.at ?? 0,
      msSinceLastBall: latest ? Date.now() - latest.at : null,
      pendingCommentary,
      pendingSummaries,
      pendingPush,
      exhaustedCommentary,
      exhaustedSummaries,
      mongoReady: mongoose.connection.readyState === 1,
      redisReady: redisOk,
      memoryBytes: process.memoryUsage().rss,
      uptimeSeconds: Math.round(process.uptime()),
    });
  });
  const root = '/api/matches/:id';
  app.use(root, (req, _res, next) => {
    if (req.params.id !== matchId) throw new HttpError(404, 'Unknown match');
    next();
  });
  app.get(root + '/snapshot', async (_req, res) => {
    const { state, seq, at } = await snapshot();
    const [balls, summaries] = await Promise.all([
      Ball.find({ matchId, seq: { $lte: seq } })
        .sort({ seq: -1 })
        .limit(72)
        .select(publicFields)
        .lean(),
      Archive.find({ cycleId: { $gte: state.cycleId - 1, $lte: state.cycleId } })
        .sort({ cycleId: -1, innings: -1 })
        .select('cycleId innings highlights exhausted -_id')
        .lean(),
    ]);
    res.json({ state, seq, at, balls, summaries, window: windowFor(state) });
  });
  app.get(root + '/archives', async (req, res) => {
    const cycleId = sequence.parse(req.query.cycleId);
    res.json({
      summaries: await Archive.find({ cycleId })
        .sort({ innings: 1 })
        .select('cycleId innings highlights exhausted -_id')
        .lean(),
    });
  });
  app.get(root + '/recent', async (req, res) => {
    const before = sequence.parse(req.query.before);
    res.json({
      balls: await Ball.find({ matchId, seq: { $lt: before } })
        .sort({ seq: -1 })
        .limit(36)
        .select(publicFields)
        .lean(),
    });
  });
  app.get(root + '/balls', async (req, res) => {
    const since = sequence.parse(req.query.since ?? '0');
    const { seq } = await snapshot();
    const cursor = Ball.find({ matchId, seq: { $gt: since, $lte: seq } })
      .sort({ seq: 1 })
      .select(publicFields)
      .lean()
      .cursor();
    res.type('json').write('{"balls":[');
    let first = true;
    const abort = new AbortController();
    res.once('close', () => abort.abort());
    try {
      for await (const row of cursor) {
        if (res.destroyed) return;
        if (!res.write((first ? '' : ',') + JSON.stringify(row)))
          await once(res, 'drain', { signal: abort.signal });
        first = false;
      }
      res.end(']}');
    } finally {
      await cursor.close();
    }
  });
  app.post(root + '/simulate', protect, admin, async (_req, res) => {
    let ball = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        ball = await tick(true);
        break;
      } catch (error) {
        if (attempt === 1 || !(error instanceof Error) || error.message !== 'Stale writer')
          throw error;
      }
    }
    if (!ball) throw new HttpError(409, 'Delivery already advanced');
    void flush(redis).catch(report);
    const safe = await Ball.findOne({ seq: ball.seq }).select(publicFields).lean();
    res.json({ ball: safe });
  });
}
