import type { Express } from 'express';
import { z } from 'zod';
import { Subscription } from '../../packages/database/push.js';
import { settings } from '../../packages/shared/config.js';
import { matchId, snapshot } from '../../packages/database/match.js';
import { HttpError } from './http.js';
import { protect } from './auth.js';
const endpoint = z
  .url()
  .max(1500)
  .refine((value) => {
    const url = new URL(value);
    return (
      url.protocol === 'https:' &&
      !url.username &&
      !url.password &&
      !url.port &&
      /^(fcm\.googleapis\.com|([a-z0-9-]+\.)*push\.services\.mozilla\.com|([a-z0-9-]+\.)*notify\.windows\.com|([a-z0-9-]+\.)*push\.apple\.com)$/.test(
        url.hostname,
      )
    );
  });
export function pushRoutes(app: Express) {
  const path = '/api/matches/demo/push';
  app.get(path, (_req, res) =>
    res.json({
      key: settings.VAPID_PUBLIC,
    }),
  );
  app.post(path + '/status', protect, async (req, res) => {
    res.json({
      owned: !!(await Subscription.exists({
        endpoint: endpoint.parse(req.body?.endpoint),
        userId: res.locals.user.id,
      })),
    });
  });
  app.post(path, protect, async (req, res) => {
    if (!settings.VAPID_PUBLIC) throw new HttpError(503, 'Wicket alerts are not configured');
    const body = z
      .object({
        endpoint,
        keys: z.object({
          auth: z.string().regex(/^[\w-]{22}$/),
          p256dh: z.string().regex(/^[\w-]{87}$/),
        }),
      })
      .parse(req.body);
    const userId = res.locals.user.id;
    await Subscription.updateOne(
      { endpoint: body.endpoint, userId },
      { $set: { ...body.keys, matchId }, $setOnInsert: { last: (await snapshot()).seq } },
      { upsert: true },
    );
    res.sendStatus(204);
  });
  app.delete(path, protect, async (req, res) => {
    await Subscription.deleteOne({
      endpoint: endpoint.parse(req.body?.endpoint),
      userId: res.locals.user.id,
    });
    res.sendStatus(204);
  });
}
