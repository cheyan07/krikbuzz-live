import { useEffect, useState, useRef, type FormEvent } from 'react';
import { NavLink } from 'react-router-dom';
import { useMutation, useQuery } from '@tanstack/react-query';
import {
  Check,
  Eye,
  EyeOff,
  MessageSquare,
  Mic,
  Send,
  Sparkles,
  Target,
  Trophy,
  X,
} from 'lucide-react';
import { api, login, query, useStore, type Session, type Snapshot } from './state.js';
import { buckets } from '../../packages/contracts/index.js';

export function Auth() {
  const [create, setCreate] = useState(false),
    [visible, reveal] = useState(false);
  const close = () => useStore.setState({ dialog: false });
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    ref.current?.showModal();
  }, []);
  const mutation = useMutation({
    mutationFn: (data: FormData) =>
      api<Session>('auth/' + (create ? 'signup' : 'login'), Object.fromEntries(data)),
    onSuccess: (auth) => useStore.setState({ auth, dialog: false }),
  });
  return (
    <dialog ref={ref} onCancel={close} aria-labelledby="authTitle" className="card padded">
      <h2 id="authTitle">
        {create ? 'Join Krikbuzz' : 'Sign in'}
        <button aria-label="Close" onClick={close}>
          <X size={20} />
        </button>
      </h2>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          mutation.mutate(new FormData(e.currentTarget));
        }}
      >
        {create && (
          <label>
            Name
            <input name="name" maxLength={50} required autoComplete="name" />
          </label>
        )}
        <label>
          Email
          <input name="email" type="email" required autoComplete="email" />
        </label>
        <label>
          Password
          <span className="field">
            <input
              name="password"
              type={visible ? 'text' : 'password'}
              minLength={8}
              maxLength={72}
              autoComplete={create ? 'new-password' : 'current-password'}
              required
            />
            <button
              type="button"
              aria-label={visible ? 'Hide password' : 'Show password'}
              onClick={() => reveal(!visible)}
            >
              {visible ? <EyeOff /> : <Eye />}
            </button>
          </span>
        </label>
        {mutation.error && <p role="alert">{mutation.error.message}</p>}
        <button className="primary w-full" disabled={mutation.isPending}>
          {mutation.isPending ? 'Please wait…' : create ? 'Create account' : 'Sign in'}
        </button>
      </form>
      <button
        className="more"
        onClick={() => {
          mutation.reset();
          setCreate(!create);
        }}
      >
        {create ? 'Already a fan? Sign in' : 'New fan? Create account'}
      </button>
    </dialog>
  );
}
type Pick = Snapshot['window'] & {
  bucket: string;
  status: string;
  points?: number;
  runs?: number;
};
export function Predict({ data: d }: { data: Snapshot }) {
  const { auth, status } = useStore();
  const w = d.window;
  const [choice, setChoice] = useState('');
  const picks = useQuery({
    queryKey: ['picks', auth?.user.id],
    enabled: !!auth,
    queryFn: () => api<{ predictions: Pick[] }>('predictions'),
    refetchInterval: 5000,
  });
  const saved = picks.data?.predictions.find(
    (p) => p.cycleId === w.cycleId && p.innings === w.innings && p.over === w.over,
  );
  const mutation = useMutation({
    mutationFn: () => api('predictions', { ...w, bucket: choice }),
    onSuccess: () => query.invalidateQueries({ queryKey: ['picks'] }),
  });
  const locked = !!saved || mutation.isSuccess;
  return (
    <section className="card padded predict">
      <h2>
        <Target />
        Predict the over
      </h2>
      <p>
        How many runs in over <b>{w.over}</b>? · Innings {w.innings}
      </p>
      <div className="buckets">
        {buckets.map((b) => (
          <button
            key={b}
            disabled={locked || mutation.isPending}
            aria-pressed={(saved?.bucket ?? choice) === b}
            onClick={() => setChoice(b)}
          >
            {b}
          </button>
        ))}
      </div>
      <button
        className="primary w-full"
        disabled={status !== 'Live' || locked || mutation.isPending || (!choice && !!auth)}
        onClick={() => (auth ? mutation.mutate() : login())}
      >
        {locked ? (
          <>
            <Check size={16} />
            Prediction saved
          </>
        ) : mutation.isPending ? (
          'Saving…'
        ) : auth ? (
          'Lock prediction'
        ) : (
          'Sign in to predict'
        )}
      </button>
      <small>Exact +10 · Adjacent +3 · Locks on first ball</small>
      {mutation.error && <p role="alert">{mutation.error.message}</p>}
      {auth && (
        <details>
          <summary>My predictions</summary>
          {picks.isError
            ? 'Could not load predictions'
            : picks.isLoading
              ? 'Loading…'
              : !picks.data?.predictions.length
                ? 'No predictions yet'
                : picks.data.predictions.slice(0, 10).map((p, n) => (
                    <p key={n}>
                      Match {p.cycleId} · {p.innings}/{p.over} · {p.bucket}
                      {p.runs !== undefined ? ' · ' + p.runs + ' runs' : ''} ·{' '}
                      {p.points === undefined ? p.status : '+' + p.points + ' pts'}
                    </p>
                  ))}
          <NavLink className="more historyLink" to="/history">
            View full match history →
          </NavLink>
        </details>
      )}
    </section>
  );
}
type Rank = { userId: string; name: string; points: number; correct: number; rank: number };
export function Board() {
  const user = useStore((s) => s.auth?.user.id);
  const result = useQuery({
    queryKey: ['board', user],
    queryFn: () =>
      api<{ leaderboard: Rank[] }>('leaderboard?view=top' + (user ? '&user=' + user : '')),
    refetchInterval: 30000,
  });
  const ranks = result.data?.leaderboard ?? [];
  return (
    <section className="card padded">
      <h2>
        <Trophy />
        Leaderboard · Top 50
      </h2>
      {result.isError ? (
        <button onClick={() => result.refetch()}>Retry rankings</button>
      ) : result.isLoading ? (
        <p>Loading…</p>
      ) : !ranks.length ? (
        <p>Rankings appear after the first prediction settles.</p>
      ) : (
        <>
          <p role="status">
            {user &&
              ranks.find((r) => r.userId === user) &&
              'Your rank · #' + ranks.find((r) => r.userId === user)!.rank}
          </p>
          <table>
            <thead>
              <tr>
                <th>Rank & fan</th>
                <th>Exact</th>
                <th>Pts</th>
              </tr>
            </thead>
            <tbody>
              {ranks.map((r) => (
                <tr key={r.userId} className={user === r.userId ? 'mine' : ''}>
                  <td>
                    #{r.rank} {r.name}
                  </td>
                  <td>{r.correct}</td>
                  <td>{r.points}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
    </section>
  );
}
type Message = { _id: string; name: string; text: string; createdAt: string };
export function Chat() {
  const { auth, status } = useStore();
  const [value, write] = useState(''),
    [cooldown, setCooldown] = useState(0),
    [before, setBefore] = useState('');
  const pane = useRef<HTMLDivElement>(null);
  const result = useQuery({
    queryKey: ['chat', before],
    queryFn: () => api<{ messages: Message[] }>('chat' + (before ? '?before=' + before : '')),
    refetchInterval: before ? false : 6000,
  });
  const messages = result.data?.messages ?? [];
  const stick = useRef(true);
  useEffect(() => {
    if (pane.current && stick.current) pane.current.scrollTop = pane.current.scrollHeight;
  }, [messages[0]?._id]);
  useEffect(() => {
    if (!cooldown) return;
    const t = setTimeout(() => setCooldown(cooldown - 1), 1000);
    return () => clearTimeout(t);
  }, [cooldown]);
  const draft = useRef<{ text: string; id: string } | null>(null);
  const mutation = useMutation({
    mutationFn: () => {
      if (draft.current?.text !== value) draft.current = { text: value, id: crypto.randomUUID() };
      return api('chat', { text: value, clientId: draft.current.id });
    },
    onSuccess: () => {
      draft.current = null;
      write('');
      stick.current = true;
      setBefore('');
      void query.invalidateQueries({ queryKey: ['chat'] });
    },
    onError: (e) => setCooldown(Number(e.message.match(/(\d+)s$/)?.[1] ?? 0)),
  });
  return (
    <section className="card padded chat">
      <h2>
        <MessageSquare />
        Fan chat
      </h2>
      {before && <button onClick={() => setBefore('')}>Latest messages</button>}
      <div
        className="messages"
        ref={pane}
        onScroll={(e) => {
          const el = e.currentTarget;
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
        }}
      >
        {messages.length === 40 && (
          <button onClick={() => setBefore(messages.at(-1)!._id)}>Earlier messages</button>
        )}
        {result.isError ? (
          <button onClick={() => result.refetch()}>Retry chat</button>
        ) : result.isLoading ? (
          'Loading chat…'
        ) : !messages.length ? (
          <div className="empty">
            <MessageSquare />
            <p>Start the conversation</p>
            <small>Share a reaction to the latest ball.</small>
          </div>
        ) : (
          [...messages].reverse().map((m) => (
            <div className="message" key={m._id}>
              <span>{m.name.slice(0, 1)}</span>
              <div>
                <b>{m.name}</b>{' '}
                <small>
                  {new Date(m.createdAt).toLocaleTimeString([], {
                    hour: '2-digit',
                    minute: '2-digit',
                  })}
                </small>
                <p>{m.text}</p>
              </div>
            </div>
          ))
        )}
      </div>
      {mutation.error && (
        <p role="alert">{cooldown ? 'Wait ' + cooldown + 's' : mutation.error.message}</p>
      )}
      {auth ? (
        <form
          className="field"
          onSubmit={(e) => {
            e.preventDefault();
            mutation.mutate();
          }}
        >
          <input
            aria-label="Chat message"
            value={value}
            maxLength={320}
            disabled={mutation.isPending}
            onChange={(e) => write(e.target.value)}
            placeholder="Send a message…"
          />
          <button
            disabled={!value.trim() || status !== 'Live' || !!cooldown || mutation.isPending}
            aria-label="Send chat"
          >
            <Send />
          </button>
        </form>
      ) : (
        <button className="outline w-full" onClick={login}>
          Sign in to chat
        </button>
      )}
    </section>
  );
}
type Speech = {
  start(): void;
  abort(): void;
  lang: string;
  onresult: (e: { results: { transcript: string }[][] }) => void;
  onerror: () => void;
  onend: () => void;
};
const browser = window as Window & {
  SpeechRecognition?: new () => Speech;
  webkitSpeechRecognition?: new () => Speech;
};
const Recognizer = browser.SpeechRecognition ?? browser.webkitSpeechRecognition;
export function Ask() {
  const [question, set] = useState(''),
    [history, save] = useState<{ q: string; a: string }[]>([]),
    [listening, listen] = useState(false),
    [error, warn] = useState('');
  const speech = useRef<Speech | null>(null);
  const live = useStore((s) => s.status === 'Live');
  useEffect(() => () => speech.current?.abort(), []);
  const mutation = useMutation({
    mutationFn: (q: string) => api<{ answer: string }>('ask', { question: q }),
    onSuccess: (r, q) => {
      save((h) => [{ q, a: r.answer }, ...h].slice(0, 12));
      set('');
    },
  });
  function voice() {
    if (!Recognizer) return;
    const mic = (speech.current = new Recognizer());
    mic.lang = 'en-IN';
    mic.onresult = (e) => set(e.results[0][0].transcript);
    mic.onerror = () => warn('Microphone unavailable. Type your question instead.');
    mic.onend = () => listen(false);
    warn('');
    try {
      mic.start();
      listen(true);
    } catch {
      mic.onerror();
    }
  }
  function submit(e: FormEvent) {
    e.preventDefault();
    if (question.trim()) mutation.mutate(question);
  }
  return (
    <section className="card padded ask">
      <h2>
        <Sparkles />
        Ask the match
      </h2>
      <p>Answers use the current match scorecard.</p>
      <div className="suggestions">
        {[
          'Who is the top scorer?',
          'What is the current run rate?',
          'Who took the last wicket?',
        ].map((q) => (
          <button key={q} onClick={() => set(q)}>
            {q}
          </button>
        ))}
      </div>
      <form className="field" onSubmit={submit}>
        <input
          aria-label="Match question"
          placeholder="Ask about this match…"
          value={question}
          onChange={(e) => set(e.target.value)}
          maxLength={360}
          disabled={mutation.isPending}
        />
        {Recognizer && (
          <button type="button" aria-label="Dictate question" disabled={listening} onClick={voice}>
            <Mic />
          </button>
        )}
        <button
          disabled={!live || !question.trim() || mutation.isPending}
          aria-label="Ask question"
        >
          <Send />
        </button>
      </form>
      <p role="status">
        {listening
          ? 'Listening…'
          : mutation.isPending
            ? 'Checking the scorecard…'
            : error || mutation.error?.message}
      </p>
      {history.map((h, n) => (
        <div className="answer" key={n}>
          <b>{h.q}</b>
          <p>{h.a}</p>
        </div>
      ))}
    </section>
  );
}
