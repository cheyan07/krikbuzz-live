import { model, Schema } from 'mongoose';
import { buckets } from '../contracts/index.js';
const target = { matchId: String, cycleId: Number, innings: Number, over: Number };
const pickSchema = new Schema(
  {
    ...target,
    userId: String,
    name: String,
    bucket: { type: String, enum: buckets, required: true },
    status: { type: String, default: 'open' },
    points: Number,
    runs: Number,
  },
  { timestamps: true },
);
pickSchema.index({ matchId: 1, cycleId: 1, innings: 1, over: 1, userId: 1 }, { unique: true });
pickSchema.index({ userId: 1, createdAt: -1 });
pickSchema.index({ userId: 1, cycleId: -1, innings: 1, over: 1 });
pickSchema.index({ cycleId: 1, status: 1 });
export const Pick = model('Pick', pickSchema);
const settlement = new Schema({
  ...target,
  seq: { type: Number, unique: true, required: true },
  runs: { type: Number, required: true },
  end: Boolean,
  done: { type: Boolean, default: false },
});
settlement.index({ done: 1, seq: 1 });
settlement.index({ cycleId: 1, done: 1, seq: -1 });
export const Settlement = model('Settlement', settlement);
