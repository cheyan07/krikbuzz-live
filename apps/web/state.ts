import { create } from 'zustand';
import { QueryClient } from '@tanstack/react-query';
import { get, set } from 'idb-keyval';
import { apply, windowFor, type Game, type Outcome } from '../../packages/cricket-engine/index.js';
import type { BallData } from '../../packages/database/match.js';
export type Ball = BallData;
export type Snapshot = {
  state: Game;
  seq: number;
  at: number;
  balls: Ball[];
  window: ReturnType<typeof windowFor>;
  summaries: { cycleId: number; exhausted?: boolean; innings: number; highlights?: string[] }[];
};
export type Session = { token: string; user: { name: string; id: string } };
export const query = new QueryClient({
  defaultOptions: { queries: { retry: 1, refetchOnWindowFocus: true } },
});
type Store = {
  data?: Snapshot;
  status: 'Connecting' | 'Live' | 'Syncing' | 'Offline' | 'Reconnecting';
  auth?: Session;
  dialog: boolean;
};
export const useStore = create<Store>(() => ({ status: 'Connecting', dialog: false }));
export function login() {
  useStore.setState({ dialog: true });
}
export function logout() {
  useStore.setState({ auth: undefined });
  query.removeQueries({ queryKey: ['picks'] });
}
export async function api<T>(
  path: string,
  body?: unknown,
  method = body ? 'POST' : 'GET',
): Promise<T> {
  const auth = useStore.getState().auth;
  const res = await fetch('/api/' + (path.startsWith('auth/') ? path : 'matches/demo/' + path), {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(auth ? { Authorization: 'Bearer ' + auth.token } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(12000),
  });
  if (res.status === 401 && auth) {
    logout();
    login();
  }
  if (res.status === 204) return undefined as T;
  const result = await res.json();
  if (!res.ok) throw Error(result.error ?? 'Request failed');
  return result;
}
function save(data: Snapshot) {
  useStore.setState({ data });
  void set('demo-snapshot-v2', data).catch(() => {});
}
export function mergeSnapshot(current: Snapshot | undefined, incoming: Snapshot): Snapshot {
  if (!current) return incoming;
  const base = incoming.seq >= current.seq ? incoming : current;
  const extra = base === incoming ? current : incoming;
  const index = new Map(extra.balls.map((b) => [b.seq, b]));
  return {
    ...base,
    balls: base.balls.map((b) => {
      const other = index.get(b.seq);
      return other?.commentary && !b.commentary ? { ...b, commentary: other.commentary } : b;
    }),
    summaries: base.summaries.map((s) =>
      s.highlights
        ? s
        : (extra.summaries.find(
            (t) => t.cycleId === s.cycleId && t.innings === s.innings && t.highlights,
          ) ?? s),
    ),
  };
}
export function live() {
  const early = new Map<number, string>();
  async function refresh(gen: number, reset = false) {
    const next = await api<Snapshot>('snapshot');
    if (closed || version !== gen) return;
    if (reset) early.clear();
    for (const b of next.balls) b.commentary ??= early.get(b.seq);
    for (const seq of early.keys()) if (seq <= next.seq) early.delete(seq);
    save(mergeSnapshot(reset ? undefined : useStore.getState().data, next));
  }
  let socket: WebSocket | undefined,
    closed = false,
    timer: number | undefined,
    attempt = 0,
    version = 0,
    last = Date.now();
  function retry() {
    if (closed) return;
    window.clearTimeout(timer);
    useStore.setState({ status: navigator.onLine ? 'Reconnecting' : 'Offline' });
    timer = window.setTimeout(connect, Math.min(12000, 500 * 2 ** attempt++) + Math.random() * 400);
  }
  async function connect() {
    if (closed) return;
    window.clearTimeout(timer);
    const gen = ++version;
    socket?.close();
    if (!navigator.onLine) return retry();
    useStore.setState({ status: 'Syncing' });
    try {
      const old = useStore.getState().data;
      if (!old || Date.now() - old.at > 180000) await refresh(gen);
      if (closed || version !== gen) return;
      const since = useStore.getState().data!.seq;
      const ws = new WebSocket(
        (location.protocol === 'https:' ? 'wss://' : 'ws://') +
          location.host +
          '/ws?matchId=demo&since=' +
          since +
          '&updates=1',
      );
      socket = ws;
      let high = Infinity;
      ws.onopen = async () => {
        last = Date.now();
        attempt = 0;
        try {
          const current = await api<Snapshot>('snapshot');
          if (gen !== version || ws.readyState !== 1) return;
          high = current.seq;
          const localSeq = useStore.getState().data?.seq ?? 0;
          save(mergeSnapshot(useStore.getState().data, current));
          if (high <= localSeq && Date.now() - current.at < 10000)
            useStore.setState({ status: 'Live' });
          void query.invalidateQueries();
        } catch {
          ws.close();
        }
      };
      ws.onmessage = (event) => {
        if (gen !== version) return;
        const msg = JSON.parse(event.data);
        const data = useStore.getState().data!;
        if (msg.type === 'ball') {
          const b = msg as Ball;
          if (b.seq <= data.seq) return;
          if (b.seq !== data.seq + 1) {
            ws.close();
            return;
          }
          last = Date.now();
          b.commentary ??= early.get(b.seq);
          early.delete(b.seq);
          const outcome = { kind: b.kind, runs: b.kind === 'no-ball' ? b.bat : b.runs } as Outcome;
          const { state, delivery } = apply(data.state, outcome);
          if (delivery.total !== b.total || delivery.legalBallCount !== b.legalBallCount) {
            void refresh(gen)
              .catch(() => {})
              .finally(() => ws.close());
            return;
          }
          save({
            state,
            seq: b.seq,
            at: b.at,
            balls: [b, ...data.balls].slice(0, 72),
            window: windowFor(state),
            summaries: data.summaries.filter((s) => s.cycleId >= state.cycleId - 1),
          });
          if (b.seq >= high) useStore.setState({ status: 'Live' });
          if (b.seq === high || b.inningsEnd) void refresh(gen).catch(() => {});
        } else if (msg.type === 'commentary') {
          if (msg.seq > data.seq) {
            if (msg.seq <= data.seq + 72) early.set(msg.seq, msg.line);
            return;
          }
          save({
            ...data,
            balls: data.balls.map((b) => (b.seq === msg.seq ? { ...b, commentary: msg.line } : b)),
          });
        } else if (msg.type === 'summary') void refresh(gen).catch(() => {});
        else void query.invalidateQueries({ queryKey: [msg.type === 'chat' ? 'chat' : 'board'] });
      };
      ws.onclose = async (event) => {
        if (gen !== version || closed) return;
        const next = ++version;
        if (event.code === 1008) await refresh(next, true).catch(() => {});
        if (version === next) retry();
      };
    } catch {
      if (gen === version) retry();
    }
  }
  void get<Snapshot>('demo-snapshot-v2')
    .then((cached) => {
      if (cached && !closed && !useStore.getState().data) useStore.setState({ data: cached });
    })
    .catch(() => {})
    .finally(connect);
  // Redis updates are hints. Repair dropped or early updates from durable rows.
  const repair = setInterval(() => {
    if (socket?.readyState === 1) void refresh(version).catch(() => {});
  }, 15000);
  const watchdog = setInterval(() => {
    if (socket?.readyState === 1 && Date.now() - last > 9500) socket.close();
  }, 3000);
  const offline = () => {
    useStore.setState({ status: 'Offline' });
    socket?.close();
  };
  window.addEventListener('online', connect);
  window.addEventListener('offline', offline);
  return () => {
    closed = true;
    version++;
    socket?.close();
    clearInterval(watchdog);
    clearInterval(repair);
    window.clearTimeout(timer);
    window.removeEventListener('online', connect);
    window.removeEventListener('offline', offline);
  };
}
