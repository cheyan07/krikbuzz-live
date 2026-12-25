import { randomBytes } from 'node:crypto';
process.env.JWT_SECRET = randomBytes(48).toString('hex');
process.env.MONGO_URL =
  'mongodb://127.0.0.1:27028/test_' +
  randomBytes(8).toString('hex') +
  '?replicaSet=rs0&directConnection=true';
process.env.REDIS_URL = 'redis://127.0.0.1:6389/14';
process.env.ORIGIN = 'http://localhost:5173';
process.env.PORT = '4100';
process.env.AI_URL = 'http://127.0.0.1:1';

process.env.REDIS_NAMESPACE = 'test';
process.env.VAPID_PRIVATE = '';
process.env.VAPID_PUBLIC = '';
process.env.VAPID_CONTACT = '';
