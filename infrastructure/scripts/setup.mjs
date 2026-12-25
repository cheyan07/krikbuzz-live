import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
writeFileSync(
  '.env',
  readFileSync('.env.example', 'utf8').replace(
    'JWT_SECRET=',
    'JWT_SECRET=' + randomBytes(48).toString('hex'),
  ),
  { flag: 'wx', mode: 0o600 },
);
