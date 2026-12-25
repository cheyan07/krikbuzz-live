import { beforeAll, afterAll, test, expect } from 'vitest';
import { once } from 'node:events';
import request from 'supertest';
import mongoose from 'mongoose';
import jwt from 'jsonwebtoken';
import { settings } from '../../packages/shared/config.js';
import { connect, disconnect, newRedis } from '../../packages/database/connection.js';
import { createApp } from '../../apps/api/app.js';
import { protect, admin } from '../../apps/api/auth.js';
import { base, errors } from '../../apps/api/http.js';
import { User } from '../../packages/database/users.js';
const redis = newRedis();
const app = createApp(redis);
const restricted = base(redis);
restricted.post('/test', protect, admin, (_req, res) => {
  res.sendStatus(204);
});
restricted.use(errors);
const data = { name: 'Ada', email: 'Ada@example.com', password: 'Test-only4!' };
beforeAll(async () => {
  await connect();
  if (redis.status !== 'ready') await once(redis, 'ready');
});
afterAll(async () => {
  redis.disconnect();
  if (/^test_[0-9a-f]{16}$/.test(mongoose.connection.name))
    await mongoose.connection.dropDatabase();
  await disconnect();
});
test('authorization and unique normalized signup', async () => {
  await request(app).get('/api/ready').expect(200);
  const { body } = await request(app)
    .post('/api/auth/signup')
    .send({ ...data, isAdmin: true, role: 'admin' })
    .expect(200);
  expect(body.user).toMatchObject({ role: 'fan', email: 'ada@example.com' });
  expect(body.user.hash).toBeUndefined();
  await request(app)
    .post('/api/auth/signup')
    .send({ ...data, email: 'ada@example.com' })
    .expect(409);
  await request(app)
    .post('/api/auth/login')
    .send({ ...data, password: 'invalid-password' })
    .expect(401);
  await request(app)
    .post('/api/auth/login')
    .send({ ...data, email: { $ne: null } })
    .expect(400);
  const result = await request(app).post('/api/auth/login').send(data).expect(200);
  const check = (token: string) =>
    request(restricted)
      .post('/test')
      .set('Authorization', 'Bearer ' + token);
  await request(restricted).post('/test').expect(401);
  await check('invalid').expect(401);
  await check(
    jwt.sign({ sub: body.user.id, iss: 'krikbuzz' }, settings.JWT_SECRET!, { expiresIn: -1 }),
  ).expect(401);
  await check(result.body.token).expect(403);
  await User.updateOne({ _id: body.user.id }, { role: 'admin' });
  await check(body.token).expect(204);
});
