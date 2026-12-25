import mongoose from 'mongoose';
import { Pick, Settlement } from '../../packages/database/picks.js';
import { points } from '../../packages/contracts/points.js';
import { buckets } from '../../packages/contracts/index.js';
export function settle() {
  return mongoose.connection.transaction(async (session) => {
    const due = await Settlement.findOneAndUpdate(
      { done: false },
      { $set: { done: true } },
      { session, sort: { seq: 1 } },
    ).lean();
    if (!due) return false;
    const { cycleId, innings, over, runs, matchId } = due;
    const key = { matchId, cycleId, innings };
    for (const bucket of buckets)
      await Pick.updateMany(
        { ...key, over, bucket, status: 'open' },
        { $set: { points: points(bucket, runs), status: 'scored', runs } },
        { session },
      );
    if (due.end)
      await Pick.updateMany({ ...key, status: 'open' }, { $set: { status: 'void' } }, { session });
    return true;
  });
}
