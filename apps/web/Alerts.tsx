import { useState, useEffect } from 'react';
import { Bell, BellRing } from 'lucide-react';
import { api, login, useStore } from './state.js';
export function Alerts() {
  const [enabled, toggle] = useState(false),
    [note, say] = useState(''),
    [busy, set] = useState(false);
  const auth = useStore((s) => s.auth);
  const supported =
    'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
  useEffect(() => {
    let valid = true;
    toggle(false);
    say('');
    if (supported && auth)
      void navigator.serviceWorker
        .getRegistration()
        .then((r) => r?.pushManager.getSubscription())
        .then(async (sub) => {
          if (sub) {
            const { owned } = await api<{ owned: boolean }>('push/status', {
              endpoint: sub.endpoint,
            });
            if (valid) toggle(owned);
          }
        })
        .catch(() => {
          if (valid) say('Could not check alert status.');
        });
    return () => {
      valid = false;
    };
  }, [supported, auth]);
  async function change() {
    if (!auth) return login();
    if (!supported) return say('Push is unavailable in this browser.');
    set(true);
    try {
      const registration = await navigator.serviceWorker.getRegistration();
      if (!registration) throw Error('Alerts require the installed production service worker.');
      const sub = await registration.pushManager.getSubscription();
      if (sub) {
        if (!(await api<{ owned: boolean }>('push/status', { endpoint: sub.endpoint })).owned)
          throw Error(
            'This browser has a different alert subscription. Turn it off in the original account first.',
          );
        await api('push', { endpoint: sub.endpoint }, 'DELETE');
        await sub.unsubscribe();
        toggle(false);
        say('Alerts off');
        return;
      }
      const { key } = await api<{ key: string }>('push');
      if (!key) throw Error('Wicket alerts are not configured.');
      if ((await Notification.requestPermission()) !== 'granted')
        throw Error('Notification permission denied.');
      const fresh = await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: key,
      });
      try {
        await api('push', fresh.toJSON());
      } catch (e) {
        await fresh.unsubscribe();
        throw e;
      }
      toggle(true);
      say('Wicket alerts on');
    } catch (e) {
      say(e instanceof Error ? e.message : 'Unable to update alerts');
    } finally {
      set(false);
    }
  }
  return (
    <div className="alerts">
      <button
        onClick={change}
        disabled={busy}
        aria-pressed={enabled}
        title={enabled ? 'Turn off wicket alerts' : 'Turn on wicket alerts'}
        aria-label="Wicket alerts"
      >
        {enabled ? <BellRing size={19} /> : <Bell size={19} />}
      </button>
      {note && (
        <button className="alertNote" onClick={() => say('')}>
          {note} ×
        </button>
      )}
    </div>
  );
}
