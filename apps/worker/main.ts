import { namespace } from '../../packages/shared/config.js';
import { Queue, Worker } from 'bullmq';
import { setTimeout as wait } from 'node:timers/promises';
import { connect, newRedis, disconnect } from '../../packages/database/connection.js';
import { Archive, Ball } from '../../packages/database/match.js';
import { settings, report, log } from '../../packages/shared/config.js';
import { InferenceDeferred } from '../../packages/shared/ai.js';
import { notify } from './notify.js';
import { settle } from './settle.js';
import { available, batchConfig, edit, editBatch, planBatches } from './editor.js';
await connect();
const redis = newRedis();
const connection = { url: settings.REDIS_URL, maxRetriesPerRequest: null };
const name = namespace + '-editor';
const { size: batchSize, timeoutMs: batchTimeoutMs } = batchConfig();
const queue = new Queue(name, {
  connection,
  defaultJobOptions: {
    attempts: 1,
    removeOnComplete: true,
    removeOnFail: true,
  },
});
// Stay within the background lane. Never exceed the prior three-worker limit.
const rawBg = process.env.AI_BACKGROUND_CONCURRENCY;
const background =
  rawBg !== undefined && rawBg !== ''
    ? Number(rawBg)
    : Math.min(2, Number(process.env.AI_CONCURRENCY || 4) - 1);
if (!Number.isInteger(background) || background < 0 || background > 3)
  throw Error('Invalid AI background limit');
let deferredUntil = 0;
const worker = new Worker(
  name,
  async (job) => {
    try {
      if (job.name === 'batch') {
        const updates = await editBatch(job.data.seqs as number[]);
        for (const update of updates)
          await redis.publish(namespace + ':demo:updates', JSON.stringify(update));
        return;
      }
      const update = await edit(job.name, job.data.id);
      if (update) await redis.publish(namespace + ':demo:updates', JSON.stringify(update));
    } catch (error) {
      if (error instanceof InferenceDeferred) {
        deferredUntil = Math.max(deferredUntil, Date.now() + error.retryAfterMs);
      }
      throw error;
    }
  },
  { connection, concurrency: Math.max(1, background), autorun: background > 0 },
);
worker.on('failed', (_job, error) => report(error));
worker.on('error', report);
queue.on('error', report);
let running = true;
for (const signal of ['SIGINT', 'SIGTERM'])
  process.once(signal, () => {
    running = false;
  });
async function reconcile() {
  if (!background || Date.now() < deferredUntil) return;
  const due = await available();
  const pending = await Ball.find(due)
    .sort({ seq: 1 })
    .limit(32)
    .select('seq at nextAttemptAt')
    .lean();
  const archives = await Archive.find(due).limit(5).lean();
  const batches = planBatches(pending, batchSize, batchTimeoutMs, Date.now());
  const jobs = [
    ...archives.map((r) => ({
      name: 'summary',
      data: { id: r.cycleId * 10 + r.innings },
      opts: { jobId: 'summary-' + (r.cycleId * 10 + r.innings) },
    })),
    ...batches.map((seqs) => ({
      name: 'batch',
      data: { seqs },
      opts: { jobId: 'batch-' + seqs.join('-') },
    })),
  ];
  if (jobs.length) await queue.addBulk(jobs);
}
async function loop(fn: () => Promise<void>, ms: number) {
  while (running) {
    try {
      await fn();
    } catch (error) {
      report(error);
    }
    await wait(ms);
  }
}
await Promise.all([
  loop(reconcile, 1000),
  loop(notify, 1200),
  loop(async () => {
    if (await settle()) await redis.publish(namespace + ':demo:updates', '{"type":"leaderboard"}');
  }, 500),
  loop(
    async () =>
      log.info(
        { jobs: await queue.getJobCounts(), pending: await Ball.countDocuments({ pending: true }) },
        'editor',
      ),
    60000,
  ),
]);
await worker.close();
await queue.close();
redis.disconnect();
await disconnect();
