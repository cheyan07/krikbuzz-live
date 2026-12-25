import { model, Schema } from 'mongoose';
import { initial, type Game, type Delivery, type Innings } from '../cricket-engine/index.js';
export const matchId = 'demo';
export interface Snapshot {
  matchId: string;
  seq: number;
  state: Game;
  at: number;
  lock: number;
}
const matchSchema = new Schema<Snapshot>({
  matchId: { type: String, unique: true },
  seq: Number,
  state: Schema.Types.Mixed,
  at: Number,
  lock: Number,
});
export const Match = model('Match', matchSchema);
type Editorial = { attempts?: number; nextAttemptAt?: number; claim?: string; exhausted?: boolean };
const editorial = { attempts: Number, nextAttemptAt: Number, claim: String, exhausted: Boolean };
export type BallData = Delivery &
  Editorial & {
    matchId: string;
    seq: number;
    at: number;
    published: boolean;
    commentary?: string;
    pending: boolean;
    pushPending: boolean;
  };
const ballSchema = new Schema<BallData>({
  ...editorial,
  matchId: String,
  seq: Number,
  at: Number,
  cycleId: Number,
  innings: Number,
  over: Number,
  ball: Number,
  legal: Boolean,
  kind: String,
  runs: Number,
  bat: Number,
  label: String,
  batter: String,
  bowler: String,
  total: Number,
  wickets: Number,
  legalBallCount: Number,
  overEnd: Boolean,
  inningsEnd: Boolean,
  overRuns: Number,
  published: Boolean,
  commentary: String,
  pending: Boolean,
  pushPending: Boolean,
});
ballSchema.index({ matchId: 1, seq: 1 }, { unique: true });
for (const flag of ['published', 'pending', 'pushPending']) ballSchema.index({ [flag]: 1, seq: 1 });
ballSchema.index({ pending: 1, nextAttemptAt: 1, seq: 1 });
ballSchema.index({ exhausted: 1 }, { sparse: true });
export const Ball = model('Ball', ballSchema);
const archiveSchema = new Schema<
  Editorial & {
    cycleId: number;
    innings: number;
    data: Innings;
    highlights?: string[];
    pending: boolean;
  }
>({
  ...editorial,
  cycleId: Number,
  innings: Number,
  data: Schema.Types.Mixed,
  highlights: { type: [String], default: undefined },
  pending: Boolean,
});
archiveSchema.index({ cycleId: 1, innings: 1 }, { unique: true });
archiveSchema.index({ pending: 1, nextAttemptAt: 1 });
archiveSchema.index({ exhausted: 1 }, { sparse: true });
export const Archive = model('Archive', archiveSchema);
export async function ensureDemo() {
  await Match.updateOne(
    { matchId },
    { $setOnInsert: { matchId, state: initial(), at: 0, seq: 0, lock: 0 } },
    { upsert: true },
  );
}
export const snapshot = () => Match.findOne({ matchId }).lean().orFail();
export const publicFields =
  '-_id -__v -published -pending -pushPending -attempts -nextAttemptAt -claim';
