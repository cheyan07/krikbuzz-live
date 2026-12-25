import { Component, type ReactNode, useEffect, lazy, Suspense } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter, NavLink, useLocation } from 'react-router-dom';
import { QueryClientProvider } from '@tanstack/react-query';
import {
  Activity,
  ChartNoAxesColumn,
  ClipboardList,
  Sparkles,
  Trophy,
  UserRound,
  LogOut,
  Radio,
  Users,
  History,
} from 'lucide-react';
import { live, login, logout, query, useStore } from './state.js';
import { Alerts } from './Alerts.js';
import { Score, Feed, Card } from './Score.js';
import { Auth, Predict, Ask, Chat, Board } from './Interact.js';
import { PredictionHistory } from './History.js';
import './style.css';
const Charts = lazy(() => import('./Charts.js'));
class StatsBoundary extends Component<{ children: ReactNode }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    return this.state.failed ? (
      <section className="card padded" role="alert">
        Statistics are unavailable. The scorecard is still saved.{' '}
        <button onClick={() => location.reload()}>Reload statistics</button>
      </section>
    ) : (
      this.props.children
    );
  }
}
function App() {
  const { auth, data: d, status, dialog } = useStore();
  const path = useLocation().pathname;
  const summaryCards =
    d?.summaries
      .filter((s) => s.highlights || path === '/scorecard')
      .map((s) => (
        <details key={s.cycleId + '-' + s.innings} open={!!s.highlights} className="card padded">
          <summary>
            Match {s.cycleId} · Innings {s.innings} · AI highlights
          </summary>
          {s.highlights?.map((line) => <p key={line}>{line}</p>) ??
            (s.exhausted ? 'Summary unavailable' : 'Summary pending')}
        </details>
      )) ?? null;
  useEffect(live, []);
  useEffect(() => {
    const observer = new IntersectionObserver(([e]) => {
      document.querySelector('.stickyNav')?.classList.toggle('compact', !e.isIntersecting);
    });
    const hero = document.querySelector('.hero');
    if (hero) observer.observe(hero);
    return () => observer.disconnect();
  }, [!!d]);
  return (
    <>
      <header>
        <div className="wrap">
          <NavLink className="brand" to="/">
            <img src="/icon.svg" width="38" height="38" alt="" />
            Krikbuzz <em>Live</em>
          </NavLink>
          <span className="matchNav">
            <Radio size={17} />
            Match centre
          </span>
          <Alerts />
          {auth && (
            <NavLink className="account historyNav" to="/history" aria-label="Prediction history">
              <History size={16} />
              <span>History</span>
            </NavLink>
          )}
          {auth ? (
            <button className="account" onClick={logout}>
              {auth.user.name} <LogOut size={16} /> Sign out
            </button>
          ) : (
            <button className="account" onClick={login}>
              <UserRound size={17} /> Sign in
            </button>
          )}
        </div>
      </header>
      {dialog && <Auth />}
      {path === '/history' ? (
        <PredictionHistory />
      ) : !d ? (
        <main className="wrap padded">
          <h2>
            {status === 'Connecting' || status === 'Syncing'
              ? 'Loading the match…'
              : 'Waiting for the match server'}
          </h2>
          <button className="outline" onClick={() => location.reload()}>
            Retry
          </button>
        </main>
      ) : (
        <main className="wrap layout">
          <div className="primaryCol">
            {status !== 'Live' && (
              <div className="notice" role="status">
                {status} · Saved score from {new Date(d.at).toLocaleString()}
              </div>
            )}
            <Score data={d} />
            <div className="stickyNav">
              <div className="mini">
                <span>{status}</span>
                {d.state.innings.map((i) => (
                  <b key={i.team}>
                    {i.team ? 'DEL' : 'MUM'} {i.total}/{i.wickets}
                  </b>
                ))}
                <span>Over {d.state.innings.at(-1)!.overs.length}</span>
              </div>
              <nav aria-label="Match sections">
                {[
                  { to: '/', label: 'Live', Icon: Activity },
                  { to: '/scorecard', label: 'Scorecard', Icon: ClipboardList },
                  { to: '/stats', label: 'Stats', Icon: ChartNoAxesColumn },
                  { to: '/ask', label: 'Ask AI', Icon: Sparkles },
                  { to: '/ranks', label: 'Ranks', Icon: Trophy },
                  { to: '/fans', label: 'Fans', Icon: Users },
                ].map(({ to, label, Icon }) => (
                  <NavLink
                    end
                    key={to}
                    to={to}
                    className={
                      to === '/fans'
                        ? ({ isActive }) => 'fans ' + (isActive ? 'active' : '')
                        : undefined
                    }
                  >
                    <Icon size={17} />
                    {label}
                  </NavLink>
                ))}
              </nav>
            </div>
            {path === '/scorecard' && summaryCards}
            {path === '/scorecard' ? (
              d.state.innings.map((i) => <Card key={i.team} i={i} />)
            ) : path === '/stats' ? (
              <StatsBoundary>
                <Suspense fallback="Loading statistics…">
                  <Charts game={d.state} />
                </Suspense>
              </StatsBoundary>
            ) : path === '/ask' ? (
              <Ask />
            ) : path === '/ranks' ? (
              <Board />
            ) : (
              <Feed data={d} />
            )}
            {path !== '/scorecard' && summaryCards}
          </div>
          <aside className={path === '/fans' ? 'showFans' : ''}>
            <Predict key={JSON.stringify(d.window) + (auth?.user.id ?? '')} data={d} />
            <Chat />
          </aside>
        </main>
      )}
    </>
  );
}
createRoot(document.getElementById('root')!).render(
  <QueryClientProvider client={query}>
    <BrowserRouter>
      <App />
    </BrowserRouter>
  </QueryClientProvider>,
);
if (import.meta.env.PROD && 'serviceWorker' in navigator)
  void navigator.serviceWorker.register('/sw.js');
