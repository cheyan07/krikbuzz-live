import { namespace } from '../../packages/shared/config.js';
import type { Redis } from 'ioredis';
import { randomUUID } from 'node:crypto';
import { HttpError } from './http.js';
// Redis TIME gives both API instances the same sliding window.
const script = `
local now=redis.call('TIME')
local ms=tonumber(now[1])*1000+math.floor(tonumber(now[2])/1000)
local window=tonumber(ARGV[1])
redis.call('ZREMRANGEBYSCORE',KEYS[1],'-inf',ms-window)
if redis.call('ZCARD',KEYS[1])>=tonumber(ARGV[2]) then
 return window+tonumber(redis.call('ZRANGE',KEYS[1],0,0,'WITHSCORES')[2])-ms
end
redis.call('ZADD',KEYS[1],ms,ARGV[3])
redis.call('PEXPIRE',KEYS[1],window)
return 0`;
export async function limit(redis: Redis, key: string, count: number, ms: number) {
  const wait = Number(
    await redis.eval(script, 1, namespace + ':limit:' + key, ms, count, randomUUID()),
  );
  if (wait > 0) throw new HttpError(429, 'Try again in ' + Math.ceil(wait / 1000) + 's');
}
