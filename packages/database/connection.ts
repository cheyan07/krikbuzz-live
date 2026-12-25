import mongoose from 'mongoose';
import { Redis } from 'ioredis';
import { settings, report } from '../shared/config.js';
export function newRedis() {
  const client = new Redis(settings.REDIS_URL, {
    enableOfflineQueue: false,
    maxRetriesPerRequest: 1,
    commandTimeout: 1500,
  });
  client.on('error', report);
  return client;
}
export async function connect() {
  mongoose.set('bufferCommands', false);
  await mongoose.connect(settings.MONGO_URL, { serverSelectionTimeoutMS: 4000 });
  await Promise.all(Object.values(mongoose.models).map((m) => m.init()));
}
export async function disconnect() {
  await mongoose.disconnect();
}
