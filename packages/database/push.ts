import { Schema, model } from 'mongoose';
export const Subscription = model(
  'Subscription',
  new Schema(
    {
      endpoint: { type: String, unique: true, required: true },
      matchId: { type: String, required: true },
      userId: { type: String, required: true },
      auth: { type: String, required: true },
      p256dh: { type: String, required: true },
      retrySeq: Number,
      retryAt: Number,
      tries: Number,
      lease: String,
      failedSeq: Number,
      last: { type: Number, required: true },
    },
    { timestamps: true },
  ).index({ matchId: 1, last: 1 }),
);
