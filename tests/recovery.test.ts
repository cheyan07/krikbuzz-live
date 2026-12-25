import { expect, vi, test } from 'vitest';
import { initial, apply, windowFor } from '../packages/cricket-engine/index.js';
import { live, useStore, type Snapshot } from '../apps/web/state.js';
vi.mock('idb-keyval', () => ({ get: async () => undefined, set: async () => undefined }));
test('old HTTP snapshot cannot undo a live ball, early commentary survives, chat cannot feed watchdog', async () => {
  vi.useFakeTimers();
  const state = initial(),
    first: Snapshot = {
      state,
      at: Date.now(),
      seq: 0,
      balls: [],
      window: windowFor(state),
      summaries: [],
    };
  useStore.setState({ data: first });
  let ws: WebSocket | undefined;
  class Fake {
    readyState = 1;
    close = vi.fn();
    constructor() {
      ws = this as unknown as WebSocket;
    }
  }
  vi.stubGlobal('WebSocket', Fake);
  vi.stubGlobal('navigator', { onLine: true });
  vi.stubGlobal('location', { protocol: 'http:', host: 'localhost' });
  vi.stubGlobal('window', {
    clearTimeout,
    setTimeout,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  });
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json(first)),
  );
  const stop = live();
  try {
    await vi.advanceTimersByTimeAsync(1);
    const socket = ws!;
    const pending = socket.onopen?.(new Event('open'));
    const publish = (msg: unknown) =>
      socket.onmessage?.(new MessageEvent('message', { data: JSON.stringify(msg) }));
    publish({ type: 'commentary', seq: 1, line: 'verified' });
    publish({
      type: 'ball',
      seq: 1,
      at: Date.now(),
      ...apply(state, { kind: 'bat', runs: 2 }).delivery,
    });
    await pending;
    expect(useStore.getState().data?.seq).toBe(1);
    expect(useStore.getState().data?.balls[0].commentary).toBe('verified');
    expect(socket.close).not.toHaveBeenCalled();
    for (let n = 0; n < 13; n++) {
      publish({ type: 'chat' });
      await vi.advanceTimersByTimeAsync(1000);
    }
    expect(socket.close).toHaveBeenCalled();
  } finally {
    stop();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});
