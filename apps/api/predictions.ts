import { once } from 'node:events';
import { z } from 'zod';
import { namespace } from '../../packages/shared/config.js';
import mongoose from 'mongoose';
import type { Redis } from 'ioredis';
import type { Express } from 'express';
import { randomUUID } from 'node:crypto';
import { Archive, Match, matchId, snapshot } from '../../packages/database/match.js';
import { Pick, Settlement } from '../../packages/database/picks.js';
import { prediction } from '../../packages/contracts/index.js';
import { overs, teams, windowFor, type Innings } from '../../packages/cricket-engine/index.js';
import { protect } from './auth.js';
import { HttpError } from './http.js';
import { report } from '../../packages/shared/config.js';
type Rank = { userId: string; name: string; points: number; correct: number };
function ranking(cycleId: number) {
  return Pick.aggregate<Rank>([
    { $match: { cycleId, status: 'scored' } },
    {
      $group: {
        _id: '$userId',
        name: { $first: '$name' },
        points: { $sum: '$points' },
        correct: { $sum: { $cond: [{ $eq: ['$points', 10] }, 1, 0] } },
      },
    },
    { $project: { userId: '$_id', _id: 0, name: 1, points: 1, correct: 1 } },
    { $sort: { points: -1, correct: -1, userId: -1 } },
  ])
    .allowDiskUse(true)
    .cursor({ batchSize: 250 });
}
const builds = new Map<string, Promise<void>>();
async function populate(redis: Redis, key: string, cycleId: number) {
  const tmp = key + randomUUID();
  let tx = redis.multi(),
    count = 0;
  async function batch() {
    const replies = await tx
      .expire(tmp, 120)
      .expire(tmp + ':rows', 120)
      .exec();
    if (!replies || replies.some(([error]) => error)) throw Error('Cache write failed');
    tx = redis.multi();
  }
  for await (const row of ranking(cycleId)) {
    tx.zadd(tmp, row.points * 100 + row.correct, row.userId).hset(
      tmp + ':rows',
      row.userId,
      JSON.stringify(row),
    );
    if (++count % 250 === 0) await batch();
  }
  if (!count) {
    await redis.set(key + ':empty', '1', 'EX', 10);
    return;
  }
  await batch();
  await redis
    .multi()
    .rename(tmp, key)
    .rename(tmp + ':rows', key + ':rows')
    .exec();
}
async function preview(redis: Redis, cycleId: number, user?: string) {
  const last = await Settlement.findOne({ cycleId, done: true }).sort({ seq: -1 }).lean();
  const key = namespace + ':board:' + cycleId + ':' + (last?.seq ?? 0);
  if (redis.status === 'ready')
    try {
      if (await redis.exists(key + ':empty')) return [];
      if (!(await redis.exists(key))) {
        if (!builds.has(key))
          builds.set(
            key,
            populate(redis, key, cycleId).finally(() => builds.delete(key)),
          );
        await builds.get(key);
      }
      const ids = await redis.zrevrange(key, 0, 49);
      const own = user && !ids.includes(user) ? await redis.zrevrank(key, user) : null;
      const top = ids.length;
      if (user && own !== null) ids.push(user);
      if (top) {
        const values = await redis.hmget(key + ':rows', ...ids);
        if (values.every(Boolean))
          return values.map((v, n) => ({ ...JSON.parse(v!), rank: n === top ? own! + 1 : n + 1 }));
      }
    } catch (error) {
      report(error);
    }
  let rank = 0;
  const rows = [];
  for await (const row of ranking(cycleId)) {
    rank++;
    if (rank <= 50 || row.userId === user) rows.push({ ...row, rank });
    if (rank >= 50 && (!user || rows.some((r) => r.userId === user))) break;
  }
  return rows;
}
function inningsSummary(inn?: Innings) {
  if (!inn) return null;
  const team = teams[inn.team];
  return {
    code: team.code,
    name: team.name,
    total: inn.total,
    wickets: inn.wickets,
    overs: overs(inn.legalBallCount),
  };
}

function deriveMatchResult(inn1?: Innings, inn2?: Innings) {
  if (!inn1 || !inn2 || !inn2.complete) return '';
  const margin = inn1.total - inn2.total;
  if (margin < 0) return teams[1].name + ' won by ' + (10 - inn2.wickets) + ' wickets';
  if (margin === 0) return 'Match tied';
  return teams[0].name + ' won by ' + margin + ' runs';
}

const historyQuery = z
  .object({
    before: z
      .string()
      .regex(/^[1-9]\d*$/)
      .transform(Number)
      .optional(),
    limit: z
      .string()
      .regex(/^[1-9]\d*$/)
      .transform(Number)
      .pipe(z.number().int().min(1).max(50))
      .optional(),
  })
  .strict();

export function predictionRoutes(app: Express, redis: Redis) {
  const root = '/api/matches/demo';
  app.post(root + '/predictions', protect, async (req, res) => {
    const input = prediction.parse(req.body);
    const user = res.locals.user;
    const pick = await mongoose.connection.transaction(async (session) => {
      // A simulation tick must write this very document too. The loser retries from a fresh snapshot.
      const match = await Match.findOneAndUpdate(
        { matchId },
        { $inc: { lock: 1 } },
        { session, returnDocument: 'after' },
      )
        .lean()
        .orFail();
      const target = windowFor(match.state);
      if (
        target.over !== input.over ||
        target.innings !== input.innings ||
        (input.cycleId !== undefined && input.cycleId !== target.cycleId)
      )
        throw new HttpError(409, 'Prediction window closed');
      const [row] = await Pick.create(
        [{ ...target, matchId, bucket: input.bucket, userId: user.id, name: user.name }],
        { session },
      );
      return row;
    });
    res.json({ prediction: pick });
  });
  app.get(root + '/predictions', protect, async (_req, res) => {
    res.json({
      predictions: await Pick.find({ userId: res.locals.user.id })
        .sort({ createdAt: -1 })
        .limit(60)
        .lean(),
    });
  });
  app.get(root + '/predictions/history', protect, async (req, res) => {
    const parsed = historyQuery.parse(req.query);
    const userId = res.locals.user.id;
    const limit = parsed.limit ?? 20;
    const [overviewRows, pageRows, current] = await Promise.all([
      Pick.aggregate<{
        _id: number;
        totalPicks: number;
        scoredPicks: number;
        openPicks: number;
        voidPicks: number;
        exactHits: number;
        adjacentHits: number;
        points: number;
      }>([
        { $match: { matchId, userId } },
        {
          $group: {
            _id: '$cycleId',
            totalPicks: { $sum: 1 },
            scoredPicks: { $sum: { $cond: [{ $eq: ['$status', 'scored'] }, 1, 0] } },
            openPicks: { $sum: { $cond: [{ $eq: ['$status', 'open'] }, 1, 0] } },
            voidPicks: { $sum: { $cond: [{ $eq: ['$status', 'void'] }, 1, 0] } },
            exactHits: {
              $sum: {
                $cond: [{ $and: [{ $eq: ['$status', 'scored'] }, { $eq: ['$points', 10] }] }, 1, 0],
              },
            },
            adjacentHits: {
              $sum: {
                $cond: [{ $and: [{ $eq: ['$status', 'scored'] }, { $eq: ['$points', 3] }] }, 1, 0],
              },
            },
            points: { $sum: { $ifNull: ['$points', 0] } },
          },
        },
      ]),
      Pick.aggregate<{
        _id: number;
        points: number;
        exact: number;
        adjacent: number;
        picksCount: number;
        scoredCount: number;
        openCount: number;
        voidCount: number;
        picks: {
          innings: number;
          over: number;
          bucket: string;
          runs?: number;
          points?: number;
          status: string;
        }[];
      }>([
        {
          $match: {
            matchId,
            userId,
            ...(parsed.before !== undefined ? { cycleId: { $lt: parsed.before } } : {}),
          },
        },
        { $sort: { cycleId: -1, innings: 1, over: 1 } },
        {
          $group: {
            _id: '$cycleId',
            points: { $sum: { $ifNull: ['$points', 0] } },
            exact: {
              $sum: {
                $cond: [{ $and: [{ $eq: ['$status', 'scored'] }, { $eq: ['$points', 10] }] }, 1, 0],
              },
            },
            adjacent: {
              $sum: {
                $cond: [{ $and: [{ $eq: ['$status', 'scored'] }, { $eq: ['$points', 3] }] }, 1, 0],
              },
            },
            picksCount: { $sum: 1 },
            scoredCount: { $sum: { $cond: [{ $eq: ['$status', 'scored'] }, 1, 0] } },
            openCount: { $sum: { $cond: [{ $eq: ['$status', 'open'] }, 1, 0] } },
            voidCount: { $sum: { $cond: [{ $eq: ['$status', 'void'] }, 1, 0] } },
            picks: {
              $push: {
                innings: '$innings',
                over: '$over',
                bucket: '$bucket',
                runs: '$runs',
                points: '$points',
                status: '$status',
              },
            },
          },
        },
        { $sort: { _id: -1 } },
        { $limit: limit + 1 },
      ]),
      snapshot(),
    ]);

    const overview = overviewRows.reduce(
      (acc, row) => {
        acc.matchesPlayed += 1;
        acc.totalPicks += row.totalPicks;
        acc.scoredPicks += row.scoredPicks;
        acc.openPicks += row.openPicks;
        acc.voidPicks += row.voidPicks;
        acc.exactHits += row.exactHits;
        acc.adjacentHits += row.adjacentHits;
        acc.totalPoints += row.points;
        if (row.points > acc.bestMatchPoints) acc.bestMatchPoints = row.points;
        return acc;
      },
      {
        matchesPlayed: 0,
        totalPicks: 0,
        scoredPicks: 0,
        openPicks: 0,
        voidPicks: 0,
        exactHits: 0,
        adjacentHits: 0,
        totalPoints: 0,
        bestMatchPoints: 0,
        hitRatePct: 0,
      },
    );
    overview.hitRatePct =
      overview.scoredPicks > 0
        ? Math.round(((overview.exactHits + overview.adjacentHits) / overview.scoredPicks) * 1000) /
          10
        : 0;

    const hasMore = pageRows.length > limit;
    const slice = hasMore ? pageRows.slice(0, limit) : pageRows;
    const cycleIds = slice.map((r) => r._id);
    const archives = cycleIds.length
      ? await Archive.find({ cycleId: { $in: cycleIds } })
          .select('cycleId innings data -_id')
          .lean()
      : [];
    const archiveByCycle = new Map<number, { inn1?: Innings; inn2?: Innings }>();
    for (const row of archives) {
      const entry = archiveByCycle.get(row.cycleId) ?? {};
      if (row.innings === 1) entry.inn1 = row.data;
      else if (row.innings === 2) entry.inn2 = row.data;
      archiveByCycle.set(row.cycleId, entry);
    }

    const matches = slice.map((row) => {
      const isCurrent = row._id === current.state.cycleId;
      const archived = archiveByCycle.get(row._id);
      const inn1 = archived?.inn1 ?? (isCurrent ? current.state.innings[0] : undefined);
      const inn2 = archived?.inn2 ?? (isCurrent ? current.state.innings[1] : undefined);
      const derived = isCurrent ? current.state.result : deriveMatchResult(inn1, inn2);
      const status = isCurrent && !current.state.result ? 'live' : derived ? 'completed' : 'ended';
      return {
        cycleId: row._id,
        status,
        innings1: inningsSummary(inn1),
        innings2: inningsSummary(inn2),
        result: derived || (isCurrent ? 'In progress' : 'Result unavailable'),
        points: row.points,
        exact: row.exact,
        adjacent: row.adjacent,
        picksCount: row.picksCount,
        scoredCount: row.scoredCount,
        openCount: row.openCount,
        voidCount: row.voidCount,
        picks: row.picks,
      };
    });

    res.json({
      overview,
      matches,
      nextCursor: hasMore ? slice.at(-1)!._id : null,
    });
  });
  app.get(root + '/leaderboard', async (req, res) => {
    const {
      state: { cycleId },
    } = await snapshot();
    if (req.query.view === 'top') {
      const user = z
        .string()
        .regex(/^[a-f0-9]{24}$/)
        .optional()
        .parse(req.query.user);
      res.json({ cycleId, leaderboard: await preview(redis, cycleId, user) });
      return;
    }
    let rank = 0;
    const abort = new AbortController();
    res.once('close', () => abort.abort());
    res.type('json').write('{"cycleId":' + cycleId + ',"leaderboard":[');
    for await (const row of ranking(cycleId)) {
      if (res.destroyed) return;
      if (!res.write((rank ? ',' : '') + JSON.stringify({ ...row, rank: ++rank })))
        await once(res, 'drain', { signal: abort.signal });
    }
    res.end(']}');
  });
}
