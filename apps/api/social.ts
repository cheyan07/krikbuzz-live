import { model, Schema, Types } from 'mongoose';
import type { Express } from 'express';
import type { Redis } from 'ioredis';
import { z } from 'zod';
import { randomUUID } from 'node:crypto';
import { snapshot, matchId } from '../../packages/database/match.js';
import { infer } from '../../packages/shared/ai.js';
import { namespace, report } from '../../packages/shared/config.js';
import { ask } from './questions.js';
import { HttpError } from './http.js';
import { limit } from './limit.js';
import { protect } from './auth.js';

const chatSchema = new Schema(
  { matchId: String, text: String, userId: String, name: String, clientId: String },
  { timestamps: true },
);
chatSchema.index({ userId: 1, clientId: 1 }, { unique: true });
chatSchema.index({ matchId: 1, _id: -1 });
export const Chat = model('Chat', chatSchema);

export function abusive(text: string) {
  const s = text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[4@]/g, 'a')
    .replace(/3/g, 'e')
    .replace(/0/g, 'o')
    .replace(/1(?=[a-z])/g, 'i')
    .replace(/!(?=[a-z])/g, 'i')
    .replace(/\$/g, 's')
    .replace(/(.)\1{2,}/gu, '$1');
  const compact = s
    .replace(/[^a-z\s]/g, '')
    .replace(/\b(?:[a-z]\s+){2,}[a-z]\b/g, (m) => m.replace(/\s/g, ''));
  return (
    /fuck|fckyou|motherfucker|asshole|bitch|bastard|dickhead|chutiya|chutiye|madarchod|maderchod|behenchod|bhenchod|bhosdi|gandu/.test(
      compact,
    ) ||
    /\b(?:idiot|moron|stupid|shit|mc|bc)\b/.test(compact) ||
    /\b(?:idiot|moron|stupid|shit|mc|bc)\b|चूतिया|मादरचोद|बहनचोद/.test(s)
  );
}

export function socialRoutes(app: Express, redis: Redis) {
  const root = '/api/matches/demo';

  app.get(root + '/chat', async (req, res) => {
    const before = z
      .string()
      .regex(/^[a-f\d]{24}$/)
      .optional()
      .parse(req.query.before);
    const messages = await Chat.find({
      matchId,
      ...(before ? { _id: { $lt: new Types.ObjectId(before) } } : {}),
    })
      .sort({ _id: -1 })
      .limit(40)
      .select('_id text name createdAt')
      .lean();
    res.json({ messages });
  });

  app.post(root + '/chat', protect, async (req, res) => {
    const { name, id: userId } = res.locals.user;
    const { text, clientId = randomUUID() } = z
      .object({ text: z.string().trim().min(1).max(320), clientId: z.uuid().optional() })
      .strict()
      .parse(req.body);

    async function replay() {
      const old = await Chat.findOne({ matchId, userId, clientId })
        .select('_id name text createdAt')
        .lean();
      if (!old) return false;
      if (old.text !== text) throw new HttpError(409, 'Message ID already used');
      res.json({ message: old });
      return true;
    }

    if (await replay()) return;
    await limit(redis, 'chat:' + userId, 5, 10000);
    const reject = () => new HttpError(422, 'Please keep chat respectful.');
    if (abusive(text)) throw reject();

    const decision = await infer(
      'moderate',
      { text },
      z.object({ safe: z.boolean() }).strict(),
    ).catch((error) => {
      report(error);
      throw new HttpError(503, 'Moderation unavailable. Message was not sent.');
    });
    if (!decision.safe) throw reject();

    const entry = await Chat.create({ matchId, name, userId, text, clientId }).catch(
      async (error) => {
        if (
          error &&
          typeof error === 'object' &&
          'code' in error &&
          error.code === 11000 &&
          (await replay())
        ) {
          return;
        }
        throw error;
      },
    );
    if (!entry) return;

    const message = { _id: entry.id, text, name, createdAt: entry.createdAt };
    void redis
      .publish(namespace + ':demo:updates', JSON.stringify({ type: 'chat', message }))
      .catch(report);
    res.json({ message });
  });

  app.post(root + '/ask', async (req, res) => {
    await limit(redis, 'ask:' + req.ip, 60, 60000);
    const { question } = z
      .object({ question: z.string().trim().min(1).max(360) })
      .strict()
      .parse(req.body);
    res.json({ answer: await ask((await snapshot()).state, question) });
  });
}
