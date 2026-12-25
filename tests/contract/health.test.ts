import { test } from 'vitest';
import request from 'supertest';
import type { Redis } from 'ioredis';
import { base, errors } from '../../apps/api/http.js';
const app = base({} as Redis);
app.use(errors);
test('health contract does not depend on storage', async () => {
  await request(app).get('/api/health').expect(200, { status: 'ok' });
});
test('malformed JSON', async () => {
  await request(app).post('/api/auth/login').type('json').send('{').expect(400);
});
