import { useState } from 'react';
import { Radio, ChevronDown, History } from 'lucide-react';
import { overs, situation, teams, type Innings } from '../../packages/cricket-engine/index.js';
import { api, useStore, type Snapshot, type Ball } from './state.js';
function Crest({ team }: { team: number }) {
  return (
    <svg className="crest" aria-hidden="true" viewBox="0 0 72 78">
      <path
        d="M36 3 66 14 62 49Q55 64 36 74 16 64 10 49L6 14Z"
        fill={team ? '#361d17' : '#052a4f'}
        stroke="currentColor"
        strokeWidth="3"
      />
      <path
        fill="currentColor"
        d={
          team
            ? 'M4 22 31 31 41 23 57 23 65 30 48 30 31 55 21 50 32 42 15 40 9 34 32 37 10 29Z'
            : 'M14 51 21 21 36 38 52 21 59 51 48 46 46 37 36 53 26 37 24 46Z'
        }
      />
      <path fill="currentColor" d="M26 57 36 61 46 57 36 67Z" />
    </svg>
  );
}
function Stadium() {
  return (
    <svg
      className="stadium"
      aria-hidden="true"
      viewBox="0 0 1100 250"
      preserveAspectRatio="xMidYMax slice"
    >
      <defs>
        <pattern id="lights" width="7" height="6" patternUnits="userSpaceOnUse">
          <rect width="5" height="4" fill="#e7fcff" rx="1" />
        </pattern>
        <pattern id="crowd" width="29" height="11" patternUnits="userSpaceOnUse">
          {[1, 5, 8, 15, 20, 23, 27].map((x, n) => (
            <circle
              key={x}
              cx={x}
              cy={(x * x + 4) % 11}
              r={n % 2 ? 1.1 : 0.6}
              fill={n % 3 ? '#a0ccf2' : '#4a6387'}
            />
          ))}
        </pattern>
        <linearGradient id="beam" x2="0" y2="1">
          <stop stopColor="#95dfff" stopOpacity=".35" />
          <stop offset="1" stopColor="#95dfff" stopOpacity="0" />
        </linearGradient>
      </defs>
      {[0, 1].map((n) => (
        <g key={n} transform={n ? 'translate(1100 0) scale(-1 1)' : ''}>
          <path d="M66 90 37 202M74 90 48 202" stroke="#627693" strokeWidth="5" />
          <path d="M35 73 107 94 480 240H130Z" fill="url(#beam)" />
          <rect
            x="35"
            y="68"
            width="76"
            height="28"
            rx="3"
            fill="url(#lights)"
            transform="rotate(16 72 84)"
          />
        </g>
      ))}
      {[160, 182, 209].map((y) => (
        <path
          key={y}
          d={'M0 ' + y + ' Q550 ' + (y + 128) + ' 1100 ' + y + 'v55H0Z'}
          fill="url(#crowd)"
          stroke="#54789a"
          strokeWidth="2"
        />
      ))}
    </svg>
  );
}
export function Chip({ value }: { value: string }) {
  return (
    <span
      className={
        'chip ' + (value === 'W' ? 'wicket' : value === '6' ? 'six' : value === '4' ? 'four' : '')
      }
    >
      {value === '0' ? '•' : value}
    </span>
  );
}
export function Score({ data: d }: { data: Snapshot }) {
  const { current: i, rr, required, remaining, target, needed } = situation(d.state);
  const live = useStore((s) => s.status);
  const over = i.overs.at(-1);
  const bowler = i.bowling[10 - (Math.min(19, Math.floor(i.legalBallCount / 6)) % 5)];
  return (
    <>
      <section className="hero">
        <Stadium />
        <div className="heroTitle">
          <span className={'badge ' + (live === 'Live' ? 'online' : '')}>
            <Radio size={14} />
            {live}
          </span>{' '}
          T20 • Match {d.state.cycleId} <span className="ml-auto">Innings {i.team + 1} of 2</span>
        </div>
        <div className="sides">
          {teams.map((t, n) => {
            const team = d.state.innings[n];
            return (
              <div key={n} className={'side side' + n}>
                <Crest team={n} />
                <div>
                  <h2>{t.name}</h2>
                  {team ? (
                    <div className="total">
                      {team.total}/{team.wickets} <small>({overs(team.legalBallCount)})</small>
                    </div>
                  ) : (
                    <div className="waiting">Yet to bat</div>
                  )}
                </div>
              </div>
            );
          })}
          <span className="vs">VS</span>
        </div>
        <div className="situation">
          {d.state.result ||
            (target
              ? teams[1].code + ' need ' + needed + ' from ' + remaining + ' balls'
              : i.complete
                ? 'Innings break · Target ' + (i.total + 1)
                : 'Mumbai Mavericks batting first')}
        </div>
        <div className="numbers">
          <span>
            CRR <b>{rr.toFixed(2)}</b>
          </span>
          {target !== null && (
            <span>
              Target <b>{target}</b>
            </span>
          )}
          {required !== null && (
            <span>
              RRR <b>{required.toFixed(2)}</b>
            </span>
          )}
          <span>
            Balls left <b>{remaining}</b>
          </span>
        </div>
      </section>
      <section className="card players">
        {i.complete ? (
          <p className="padded">
            Innings complete · {i.total}/{i.wickets}
          </p>
        ) : (
          <div className="gridStats">
            {[i.striker, i.partner].map((id, n) => {
              const b = i.batting[id];
              return (
                <div key={id}>
                  <small>{n ? 'Non-striker' : 'On strike'}</small>
                  <p>
                    {b.name}{' '}
                    <b>
                      {b.runs} <small>({b.balls})</small>
                    </b>
                  </p>
                </div>
              );
            })}
            <div>
              <small>Bowling</small>
              <p>
                {bowler.name}{' '}
                <b>
                  {bowler.wickets}/{bowler.runs} <small>({overs(bowler.balls)})</small>
                </b>
              </p>
            </div>
          </div>
        )}
        <div className="over">
          <small>Over {i.overs.length || 1}</small>
          <div className="flex flex-wrap gap-1.5">
            {over?.chips.map((c, n) => (
              <Chip key={n} value={c} />
            ))}
            {Array.from(
              {
                length:
                  i.complete || (over && i.legalBallCount % 6 === 0 && d.balls[0]?.overEnd)
                    ? 0
                    : 6 - (i.legalBallCount % 6),
              },
              (_, j) => (
                <span className="future" key={j} />
              ),
            )}
          </div>
          <b className="ml-auto">{over?.runs ?? 0} runs</b>
        </div>
      </section>
    </>
  );
}
export function Feed({ data }: { data: Snapshot }) {
  const [history, setHistory] = useState<Ball[]>([]),
    [error, setError] = useState(''),
    [busy, setBusy] = useState(false);
  const list = history.length ? history : data.balls;
  async function older(newer = false) {
    setBusy(true);
    try {
      const base = history.length ? history : data.balls;
      const r = await api<{ balls: Ball[] }>(
        'recent?before=' + (newer ? base[0].seq + 37 : base.at(-1)!.seq),
      );
      if (r.balls.length) setHistory(r.balls.slice(0, 36));
      setError('');
    } catch {
      setError('Could not load earlier balls. Try again.');
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="card feed">
      <h2>
        {history.length ? 'Earlier deliveries' : 'Ball by ball'}
        {history.length > 0 && <button onClick={() => setHistory([])}>Back to live</button>}
      </h2>
      {history.length > 0 && (
        <button disabled={busy} onClick={() => void older(true)}>
          Newer deliveries
        </button>
      )}
      {!list.length && <p>Waiting for the first delivery…</p>}
      {list.map((b, n) => {
        const prev = list[n - 1];
        return (
          <div key={b.seq}>
            {(!prev || prev.over !== b.over || prev.innings !== b.innings) && (
              <div className="divider">
                Match {b.cycleId} · Innings {b.innings} · Over {b.over}
                <span>{b.overRuns} runs</span>
              </div>
            )}
            <article>
              <small>
                {b.over - 1}.{b.ball}
              </small>
              <Chip value={b.label} />
              <div>
                <strong>
                  {b.bowler} to {b.batter}
                </strong>
                <p>
                  {b.commentary ??
                    (b.kind === 'wicket'
                      ? 'Bowled!'
                      : b.runs +
                        ' ' +
                        (b.runs === 1 ? 'run' : 'runs') +
                        (b.kind === 'bat' ? '' : ' · ' + b.kind))}
                </p>
                <small>
                  {b.commentary
                    ? 'AI commentary'
                    : b.exhausted
                      ? 'AI commentary unavailable'
                      : 'AI commentary pending'}
                </small>
              </div>
              <b>
                {b.total}/{b.wickets}
              </b>
            </article>
          </div>
        );
      })}
      {error && <p role="alert">{error}</p>}
      {list.at(-1) && list.at(-1)!.seq > 1 && (
        <button className="more" disabled={busy} onClick={() => void older()}>
          <History size={16} /> Earlier deliveries <ChevronDown size={15} />
        </button>
      )}
    </section>
  );
}
export function Card({ i }: { i: Innings }) {
  return (
    <section className="card padded">
      <h2>
        {teams[i.team].name} · {i.total}/{i.wickets}
      </h2>
      <table>
        <thead>
          <tr>
            <th>Batter</th>
            {['R', 'B', '4s', '6s', 'SR'].map((k) => (
              <th key={k}>{k}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {i.batting.map((b, n) => (
            <tr key={n}>
              <td>
                {b.name}
                {i.striker === n && !i.complete ? ' *' : ''}
                <small>{b.out ? ' out' : n > i.wickets + 1 ? ' DNB' : ''}</small>
              </td>
              <td>{b.runs}</td>
              <td>{b.balls}</td>
              <td>{b.fours}</td>
              <td>{b.sixes}</td>
              <td>{b.balls ? ((100 * b.runs) / b.balls).toFixed(1) : '–'}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p>
        Extras ·{' '}
        {Object.entries(i.extras)
          .map(([k, v]) => k + ' ' + v)
          .join(', ')}
      </p>
      <p>Partnership · {i.partnership} runs</p>
      <h3>Fall of wickets</h3>
      <p>
        {i.falls
          .map((f, j) => f.score + '–' + (j + 1) + ' (' + f.player + ', ' + f.overs + ')')
          .join(', ') || 'None'}
      </p>
      <table>
        <thead>
          <tr>
            {['Bowler', 'O', 'R', 'W', 'Econ'].map((k) => (
              <th key={k}>{k}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {i.bowling
            .filter((b) => b.balls || b.runs)
            .map((b) => (
              <tr key={b.name}>
                <td>{b.name}</td>
                <td>{overs(b.balls)}</td>
                <td>{b.runs}</td>
                <td>{b.wickets}</td>
                <td>{b.balls ? ((6 * b.runs) / b.balls).toFixed(2) : '–'}</td>
              </tr>
            ))}
        </tbody>
      </table>
    </section>
  );
}
