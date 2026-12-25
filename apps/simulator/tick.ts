import { namespace } from '../../packages/shared/config.js';
import { Settlement } from '../../packages/database/picks.js';
import mongoose from 'mongoose';
import type { Redis } from 'ioredis';
import { apply, generate, type Outcome } from '../../packages/cricket-engine/index.js';
import { Archive, Match, Ball, matchId, snapshot } from '../../packages/database/match.js';
export async function tick(force = false, outcome?: Outcome) {
  const observed = await snapshot();
  return mongoose.connection.transaction(
    async (session) => {
      const previous = await Match.findOne({ matchId, seq: observed.seq }).session(session).lean();
      const at = Date.now();
      if (!previous || (!force && at - previous.at < 2500)) return null;
      const { state, delivery } = apply(previous.state, outcome ?? generate(previous.state));
      const seq = previous.seq + 1;
      const changed = await Match.updateOne(
        { matchId, seq: previous.seq },
        { $set: { state, seq, at } },
        { session },
      );
      if (changed.modifiedCount !== 1) throw Error('Stale writer');
      const data = { ...delivery, matchId, seq, at };
      await Ball.create(
        [{ ...data, published: false, pending: true, pushPending: delivery.kind === 'wicket' }],
        { session },
      );
      if (delivery.inningsEnd || delivery.overEnd)
        await Settlement.create(
          [
            {
              matchId,
              seq,
              cycleId: delivery.cycleId,
              innings: delivery.innings,
              over: delivery.over,
              runs: delivery.overRuns,
              end: delivery.inningsEnd,
            },
          ],
          { session },
        );
      if (delivery.inningsEnd)
        await Archive.create(
          [
            {
              cycleId: delivery.cycleId,
              innings: delivery.innings,
              data: state.innings.at(-1),
              pending: true,
            },
          ],
          { session },
        );
      return data;
    },
    { writeConcern: { w: 'majority' } },
  );
}
// The delivery doubles as its outbox entry. A crash between publish and update only repeats a hint.
export async function flush(redis: Redis) {
  const rows = await Ball.find({ published: false })
    .sort({ seq: 1 })
    .limit(200)
    .select('seq')
    .lean();
  if (!rows.length) return;
  const seq = rows.at(-1)!.seq;
  await redis.publish(namespace + ':demo:balls', String(seq));
  await Ball.updateMany({ published: false, seq: { $lte: seq } }, { $set: { published: true } });
}
