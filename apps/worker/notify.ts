import { randomUUID } from 'node:crypto';
import push from 'web-push';
import { Subscription } from '../../packages/database/push.js';
import { Ball, matchId } from '../../packages/database/match.js';
import { settings, report } from '../../packages/shared/config.js';
export async function notify() {
  const rows = await Ball.find({ pushPending: true }).sort({ seq: 1 }).limit(20).lean();
  for (const b of rows) {
    if (
      settings.VAPID_PUBLIC &&
      settings.VAPID_PRIVATE &&
      settings.VAPID_CONTACT &&
      Date.now() - b.at < 90000
    ) {
      const vapidDetails = {
        subject: settings.VAPID_CONTACT,
        publicKey: settings.VAPID_PUBLIC,
        privateKey: settings.VAPID_PRIVATE,
      };
      for await (const sub of Subscription.find({ matchId, last: { $lt: b.seq } }).cursor()) {
        if (Date.now() - b.at >= 90000) break;
        const lease = randomUUID();
        const tries = sub.retrySeq === b.seq ? (sub.tries ?? 0) + 1 : 1;
        if (tries > 3) {
          await Subscription.updateOne(
            { _id: sub._id, last: sub.last, retryAt: { $lte: Date.now() }, retrySeq: b.seq },
            { $set: { last: b.seq, failedSeq: b.seq } },
          );
          continue;
        }
        const claimed = await Subscription.updateOne(
          {
            _id: sub._id,
            last: sub.last,
            $or: [{ retryAt: { $exists: false } }, { retryAt: { $lte: Date.now() } }],
          },
          { $set: { retrySeq: b.seq, retryAt: Date.now() + 15000, lease, tries } },
        );
        if (!claimed.modifiedCount) continue;
        const own = { _id: sub._id, lease };
        try {
          await push.sendNotification(
            { endpoint: sub.endpoint, keys: { auth: sub.auth, p256dh: sub.p256dh } },
            JSON.stringify({
              seq: b.seq,
              text: b.bowler + ' bowls ' + b.batter + ' · ' + b.total + '/' + b.wickets,
            }),
            {
              vapidDetails,
              topic: 'demo-' + b.seq,
              TTL: Math.max(1, Math.ceil((b.at + 90000 - Date.now()) / 1000)),
              timeout: 4000,
            },
          );
          await Subscription.updateOne(own, {
            $set: { last: b.seq },
            $unset: { lease: 1, retryAt: 1, retrySeq: 1, tries: 1 },
          });
        } catch (error) {
          if (error instanceof push.WebPushError && [404, 410].includes(error.statusCode))
            await Subscription.deleteOne(own);
          else {
            report(error);
            await Subscription.updateOne(own, {
              $unset: { lease: 1 },
              $set:
                tries >= 3
                  ? { last: b.seq, failedSeq: b.seq, retryAt: 0 }
                  : { retryAt: Date.now() + 5000 * 2 ** (tries - 1) },
            });
          }
        }
      }
      // Keep wickets ordered even when more than one worker drains the outbox.
      if (
        Date.now() - b.at < 90000 &&
        (await Subscription.exists({ matchId, last: { $lt: b.seq } }))
      )
        return;
    }
    await Ball.updateOne({ _id: b._id }, { $set: { pushPending: false } });
  }
}
