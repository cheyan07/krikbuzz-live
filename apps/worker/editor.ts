import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { infer, InferenceBlocked, InferenceDeferred } from '../../packages/shared/ai.js';
import { Ball, Archive, type BallData } from '../../packages/database/match.js';
import { overs, teams, type Innings } from '../../packages/cricket-engine/index.js';
export function deliveryFacts(b: BallData) {
  const outcome =
    b.kind === 'wicket'
      ? 'bowled!'
      : b.kind === 'wide'
        ? 'a wide'
        : b.kind === 'no-ball'
          ? 'no-ball, ' + b.bat + ' off the bat'
          : b.kind === 'bye' || b.kind === 'leg-bye'
            ? b.runs + ' ' + b.kind + (b.runs === 1 ? '' : 's')
            : ['a dot ball', 'a single', 'two runs', 'three runs', 'four!', '', 'six!'][b.runs];
  return {
    bowler: b.bowler,
    batter: b.batter,
    outcome: outcome.replace('!', ''),
    score: b.total + '/' + b.wickets,
  };
}
// Only the grammar can connect facts. No raw model text is interpolated into slots.
export function renderLine(facts: ReturnType<typeof deliveryFacts>, line: string) {
  const grammar =
    /^(?:(?:Here we go|From the crease|Now|Here comes the delivery)[,:] )?(?:<bowler> (?:to|bowls to|delivers to) <batter>|<batter> (?:faces|is facing|takes on) <bowler>)(?: — | - |: |, )(?:and (?:that is |it's )?|that is |it's )?<outcome>[.!]?(?: (?:Score|The score|That makes it|Now|Score now)(?: is|:)? <score>[.!]?)?$/;
  if (!grammar.test(line)) throw Error('Unsupported commentary');
  return line.replace(/<(bowler|batter|outcome|score)>/g, (_, k: keyof typeof facts) => facts[k]);
}
export function highlights(i: Innings) {
  const top = i.batting.filter((b) => b.balls || b.runs).sort((a, b) => b.runs - a.runs)[0];
  const most = i.bowling
    .filter((b) => b.balls || b.runs)
    .sort((a, b) => b.wickets - a.wickets || b.balls - a.balls)[0];
  const best = Math.max(...i.overs.map((o) => o.runs));
  return [
    teams[i.team].name +
      ' finished on ' +
      i.total +
      '/' +
      i.wickets +
      ' in ' +
      overs(i.legalBallCount) +
      ' overs.',
    ...(top ? [top.name + ' scored ' + top.runs + ' off ' + top.balls + ' balls.'] : []),
    most.name + ' took ' + most.wickets + ' wickets for ' + most.runs + ' runs.',
    'Over ' + (1 + i.overs.findIndex((o) => o.runs === best)) + ' brought ' + best + ' runs.',
    'Extras contributed ' + Object.values(i.extras).reduce((a, b) => a + b, 0) + ' runs.',
  ];
}
const due = () => ({
  pending: true,
  $or: [{ nextAttemptAt: { $exists: false } }, { nextAttemptAt: { $lte: Date.now() } }],
});
const maxAttempts = 3;
export const editorLeaseMs = 60000;
export const defaultBatchSize = 4;
export const defaultBatchTimeoutMs = 8500;
export function batchConfig() {
  const size = Number(process.env.AI_BATCH_SIZE || defaultBatchSize);
  const timeoutMs = Number(process.env.AI_BATCH_TIMEOUT_MS || defaultBatchTimeoutMs);
  if (!Number.isInteger(size) || size < 1 || size > 4)
    throw Error('Invalid AI_BATCH_SIZE (must be 1..4)');
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 15000)
    throw Error('Invalid AI_BATCH_TIMEOUT_MS (must be 1000..15000)');
  return { size, timeoutMs };
}
const lineSchema = z.object({ line: z.string().min(1).max(240) }).strict();
const batchLineSchema = z
  .object({
    results: z.array(
      z
        .object({
          seq: z.number().int().min(1),
          status: z.enum(['ok', 'invalid', 'unresolved']),
          line: z.string().min(1).max(240).optional(),
        })
        .strict(),
    ),
  })
  .strict();
const summarySchema = z.object({ highlights: z.array(z.string()).length(3) }).strict();

// Select full micro-batches immediately; flush partial batches once oldest ball hits timeoutMs.
export function planBatches(
  pending: ReadonlyArray<{ seq: number; at: number; nextAttemptAt?: number }>,
  size = defaultBatchSize,
  timeoutMs = defaultBatchTimeoutMs,
  now = Date.now(),
): number[][] {
  if (!pending.length) return [];
  const sorted = [...pending].sort((a, b) => a.seq - b.seq);
  const batches: number[][] = [];
  for (let i = 0; i < sorted.length; i += size) {
    const chunk = sorted.slice(i, i + size);
    if (chunk.length >= size) {
      batches.push(chunk.map((row) => row.seq));
    } else {
      const oldestReadyAt = Math.min(...chunk.map((row) => row.nextAttemptAt ?? row.at));
      if (now - oldestReadyAt >= timeoutMs) batches.push(chunk.map((row) => row.seq));
    }
  }
  return batches;
}

// Stable across claim changes, but a different row or different facts cannot reuse a receipt.
function operation(kind: string, id: unknown, facts: unknown) {
  return createHash('sha256')
    .update(JSON.stringify([kind, String(id), facts]))
    .digest('hex');
}

// Manual, single-item salvage only. This path can never create an inference request.
export async function recoverCommentary(seq: number) {
  const row = await Ball.findOne({
    seq,
    exhausted: true,
    pending: false,
    commentary: { $exists: false },
  }).lean();
  if (!row) return false;
  const facts = deliveryFacts(row);
  const reply = await infer(
    'receipt',
    { operation: operation('line', row._id, facts) },
    lineSchema,
  );
  const commentary = renderLine(facts, reply.line);
  const saved = await Ball.updateOne(
    { _id: row._id, exhausted: true, pending: false, commentary: { $exists: false } },
    { $set: { commentary, exhausted: false } },
  );
  return saved.modifiedCount === 1;
}
export async function available() {
  // A crash on the final attempt must also terminate the retry cycle.
  for (const model of [Ball, Archive])
    await model.collection.updateMany(
      { ...due(), attempts: { $gte: maxAttempts } },
      { $set: { pending: false, exhausted: true }, $unset: { claim: 1 } },
    );
  return due();
}
export async function edit(kind: string, id: number) {
  const cycleId = Math.floor(id / 10),
    innings = id % 10;
  const claim = randomUUID();
  const filter = { ...due(), attempts: { $not: { $gte: maxAttempts } } };
  const lease = {
    $inc: { attempts: 1 },
    $set: { claim, nextAttemptAt: Date.now() + editorLeaseMs },
  };
  const model = kind === 'line' ? Ball : Archive;
  const row =
    kind === 'line'
      ? await Ball.findOneAndUpdate({ ...filter, seq: id }, lease, {
          returnDocument: 'after',
        }).lean()
      : await Archive.findOneAndUpdate({ ...filter, cycleId, innings }, lease, {
          returnDocument: 'after',
        }).lean();
  if (!row) return;
  const own = { _id: row._id, claim };
  try {
    const done = { pending: false };
    const clear = { claim: 1, nextAttemptAt: 1 };
    if ('seq' in row) {
      const facts = deliveryFacts(row);
      const reply = await infer('commentary', facts, lineSchema, operation('line', row._id, facts));
      const line = renderLine(facts, reply.line);
      if (
        (await Ball.updateOne(own, { $set: { commentary: line, ...done }, $unset: clear }))
          .modifiedCount
      )
        return { type: 'commentary', seq: id, line };
    } else {
      const facts = highlights(row.data);
      const result = await infer(
        'summary',
        { facts },
        summarySchema,
        operation('summary', row._id, facts),
      );
      if (
        new Set(result.highlights).size !== 3 ||
        result.highlights.some((s) => !facts.includes(s))
      )
        throw Error('Unsupported highlights');
      if (
        (await Archive.updateOne(own, { $set: { ...result, ...done }, $unset: clear }))
          .modifiedCount
      )
        return { type: 'summary', cycleId, innings, ...result };
    }
  } catch (error) {
    const tries = row.attempts ?? 1;
    await model.collection.updateOne(own, {
      $unset: { claim: 1 },
      $set:
        error instanceof InferenceDeferred
          ? {
              attempts: Math.max(0, tries - 1),
              nextAttemptAt: Date.now() + error.retryAfterMs,
            }
          : error instanceof InferenceBlocked || tries >= maxAttempts
            ? { pending: false, exhausted: true }
            : { nextAttemptAt: Date.now() + 60000 * 2 ** (tries - 1) },
    });
    throw error;
  }
}

export interface CommentaryUpdate {
  type: 'commentary';
  seq: number;
  line: string;
}

// Asynchronous micro-batch of up to 4 persisted balls with per-item claim & validation.
export async function editBatch(seqs: number[]): Promise<CommentaryUpdate[]> {
  const unique = [...new Set(seqs)].sort((a, b) => a - b);
  if (!unique.length || unique.length > 4) throw Error('Batch must contain 1..4 unique sequences');
  const filter = { ...due(), attempts: { $not: { $gte: maxAttempts } } };
  const claimed: Array<{
    _id: unknown;
    seq: number;
    claim: string;
    attempts: number;
    facts: ReturnType<typeof deliveryFacts>;
    operation: string;
  }> = [];
  for (const seq of unique) {
    const claim = randomUUID();
    const row = await Ball.findOneAndUpdate(
      { ...filter, seq },
      { $inc: { attempts: 1 }, $set: { claim, nextAttemptAt: Date.now() + editorLeaseMs } },
      { returnDocument: 'after' },
    ).lean();
    if (!row) continue;
    const facts = deliveryFacts(row);
    claimed.push({
      _id: row._id,
      seq: row.seq,
      claim,
      attempts: row.attempts ?? 1,
      facts,
      operation: operation('line', row._id, facts),
    });
  }
  if (!claimed.length) return [];

  const failRow = async (
    entry: (typeof claimed)[number],
    blocked: boolean,
    deferredMs?: number,
  ): Promise<void> => {
    await Ball.collection.updateOne(
      { _id: entry._id as never, claim: entry.claim },
      {
        $unset: { claim: 1 },
        $set:
          deferredMs !== undefined
            ? {
                attempts: Math.max(0, entry.attempts - 1),
                nextAttemptAt: Date.now() + deferredMs,
              }
            : blocked || entry.attempts >= maxAttempts
              ? { pending: false, exhausted: true }
              : { nextAttemptAt: Date.now() + 60000 * 2 ** (entry.attempts - 1) },
      },
    );
  };

  let reply: z.infer<typeof batchLineSchema>;
  try {
    reply = await infer(
      'commentary/batch',
      {
        items: claimed.map((entry) => ({
          seq: entry.seq,
          operation: entry.operation,
          ...entry.facts,
        })),
      },
      batchLineSchema,
    );
  } catch (error) {
    if (error instanceof InferenceDeferred) {
      for (const entry of claimed) await failRow(entry, false, error.retryAfterMs);
      throw error;
    }
    const blocked = error instanceof InferenceBlocked;
    for (const entry of claimed) await failRow(entry, blocked);
    throw error;
  }

  const bySeq = new Map<number, (typeof reply.results)[number]>();
  const duplicates = new Set<number>();
  for (const item of reply.results) {
    if (bySeq.has(item.seq)) duplicates.add(item.seq);
    else bySeq.set(item.seq, item);
  }

  const updates: CommentaryUpdate[] = [];
  for (const entry of claimed) {
    const item = duplicates.has(entry.seq) ? undefined : bySeq.get(entry.seq);
    if (!item || item.status === 'invalid') {
      await failRow(entry, false);
      continue;
    }
    if (item.status === 'unresolved') {
      // Fence immediately so ambiguous outcomes do not trigger duplicate inference.
      await failRow(entry, true);
      continue;
    }
    if (!item.line) {
      await failRow(entry, false);
      continue;
    }
    let line: string;
    try {
      line = renderLine(entry.facts, item.line);
    } catch {
      await failRow(entry, false);
      continue;
    }
    const saved = await Ball.updateOne(
      { _id: entry._id, claim: entry.claim },
      { $set: { commentary: line, pending: false }, $unset: { claim: 1, nextAttemptAt: 1 } },
    );
    if (saved.modifiedCount === 1) updates.push({ type: 'commentary', seq: entry.seq, line });
  }
  return updates;
}
