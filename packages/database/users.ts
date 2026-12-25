import { model, Schema } from 'mongoose';
export const User = model(
  'User',
  new Schema(
    {
      email: { type: String, required: true, unique: true },
      name: { type: String, required: true },
      hash: { type: String, required: true, select: false },
      role: { type: String, enum: ['fan', 'admin'], default: 'fan', required: true },
    },
    { timestamps: true },
  ),
);
