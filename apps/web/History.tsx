import { useEffect, useState } from 'react';
import { NavLink } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { ArrowLeft, ChevronDown, History, Target, Trophy } from 'lucide-react';
import { api, login, useStore } from './state.js';

type InningsBrief = {
  code: string;
  name: string;
  total: number;
  wickets: number;
  overs: string;
};

type PickRow = {
  innings: number;
  over: number;
  bucket: string;
  runs?: number;
  points?: number;
  status: string;
};

type MatchHistory = {
  cycleId: number;
  status: 'live' | 'completed' | 'ended';
  innings1: InningsBrief | null;
  innings2: InningsBrief | null;
  result: string;
  points: number;
  exact: number;
  adjacent: number;
  picksCount: number;
  scoredCount: number;
  openCount: number;
  voidCount: number;
  picks: PickRow[];
};

type HistoryResponse = {
  overview: {
    matchesPlayed: number;
    totalPicks: number;
    scoredPicks: number;
    openPicks: number;
    voidPicks: number;
    exactHits: number;
    adjacentHits: number;
    totalPoints: number;
    bestMatchPoints: number;
    hitRatePct: number;
  };
  matches: MatchHistory[];
  nextCursor: number | null;
};

function scoreText(inn: InningsBrief | null) {
  return inn ? `${inn.code} ${inn.total}/${inn.wickets} (${inn.overs})` : 'Yet to bat';
}

export function PredictionHistory() {
  const auth = useStore((s) => s.auth);
  const [cursor, setCursor] = useState<number | null>(null);
  const [pages, setPages] = useState<MatchHistory[]>([]);
  const [highlightsByCycle, setHighlightsByCycle] = useState<
    Record<
      number,
      { loading?: boolean; error?: boolean; items?: { innings: number; lines: string[] }[] }
    >
  >({});

  useEffect(() => {
    setCursor(null);
    setPages([]);
    setHighlightsByCycle({});
  }, [auth?.user.id]);

  const queryRes = useQuery({
    queryKey: ['picks', 'history', auth?.user.id, cursor],
    enabled: !!auth,
    queryFn: () =>
      api<HistoryResponse>(
        'predictions/history?limit=20' + (cursor !== null ? '&before=' + cursor : ''),
      ),
  });

  useEffect(() => {
    if (!queryRes.data) return;
    setPages((prev) => {
      if (cursor === null) return queryRes.data.matches;
      const seen = new Set(prev.map((m) => m.cycleId));
      return [...prev, ...queryRes.data.matches.filter((m) => !seen.has(m.cycleId))];
    });
  }, [queryRes.data, cursor]);

  async function loadHighlights(cycleId: number) {
    if (highlightsByCycle[cycleId]?.items || highlightsByCycle[cycleId]?.loading) return;
    setHighlightsByCycle((prev) => ({ ...prev, [cycleId]: { loading: true } }));
    try {
      const res = await api<{
        summaries: { innings: number; highlights?: string[] }[];
      }>('archives?cycleId=' + cycleId);
      const items = res.summaries
        .filter((s) => s.highlights && s.highlights.length > 0)
        .map((s) => ({ innings: s.innings, lines: s.highlights! }));
      setHighlightsByCycle((prev) => ({ ...prev, [cycleId]: { items } }));
    } catch {
      setHighlightsByCycle((prev) => ({ ...prev, [cycleId]: { error: true } }));
    }
  }

  const overview = queryRes.data?.overview;
  const nextCursor = queryRes.data?.nextCursor ?? null;

  return (
    <main className="wrap historyPage">
      <div className="historyTop">
        <NavLink className="outline backLink" to="/">
          <ArrowLeft size={16} /> Back to live match
        </NavLink>
      </div>

      <section className="card padded">
        <h2>
          <History />
          Prediction history
        </h2>
        {!auth ? (
          <div className="historyEmpty">
            <p>
              Sign in to view all matches you predicted in, your over-by-over results, and your
              all-time points.
            </p>
            <button className="primary" onClick={login}>
              Sign in to view history
            </button>
          </div>
        ) : queryRes.isLoading && !pages.length ? (
          <p>Loading your prediction history…</p>
        ) : queryRes.isError && !pages.length ? (
          <div className="historyEmpty">
            <p role="alert">{queryRes.error.message}</p>
            <button className="outline" onClick={() => void queryRes.refetch()}>
              Retry
            </button>
          </div>
        ) : overview && overview.totalPicks === 0 ? (
          <div className="historyEmpty">
            <p>
              You haven&apos;t locked any predictions yet. Pick an over on the live match to start
              tracking your record.
            </p>
            <NavLink className="primary backLink" to="/">
              Go to live match
            </NavLink>
          </div>
        ) : (
          <>
            {overview && (
              <div className="overviewGrid">
                <div className="statTile">
                  <small>Matches played</small>
                  <b>{overview.matchesPlayed}</b>
                </div>
                <div className="statTile accent">
                  <small>Total points</small>
                  <b>{overview.totalPoints}</b>
                </div>
                <div className="statTile">
                  <small>Exact (+10)</small>
                  <b>{overview.exactHits}</b>
                </div>
                <div className="statTile">
                  <small>Adjacent (+3)</small>
                  <b>{overview.adjacentHits}</b>
                </div>
                <div className="statTile">
                  <small>Hit rate</small>
                  <b>{overview.hitRatePct.toFixed(1)}%</b>
                </div>
                <div className="statTile">
                  <small>Best match</small>
                  <b>{overview.bestMatchPoints} pts</b>
                </div>
              </div>
            )}

            {overview && (
              <p className="historyMeta">
                {overview.totalPicks} total predictions · {overview.scoredPicks} scored ·{' '}
                {overview.openPicks} open · {overview.voidPicks} void
              </p>
            )}

            <div className="historyList">
              {pages.map((match, idx) => {
                const hl = highlightsByCycle[match.cycleId];
                return (
                  <details key={match.cycleId} className="historyCard" open={idx === 0}>
                    <summary className="historySummary">
                      <div className="historyMatchInfo">
                        <div className="historyTitleRow">
                          <span className={'badge ' + (match.status === 'live' ? 'online' : '')}>
                            {match.status === 'live' ? 'Live' : 'Completed'}
                          </span>
                          <b>Match {match.cycleId}</b>
                        </div>
                        <p className="historyScore">
                          {scoreText(match.innings1)} vs {scoreText(match.innings2)}
                        </p>
                        <small>{match.result}</small>
                      </div>
                      <div className="historyPoints">
                        <b>
                          <Trophy size={15} /> {match.points} pts
                        </b>
                        <small>
                          {match.picksCount} {match.picksCount === 1 ? 'pick' : 'picks'} ·{' '}
                          {match.exact} exact · {match.adjacent} adj
                        </small>
                      </div>
                    </summary>

                    <div className="historyBody">
                      <table>
                        <thead>
                          <tr>
                            <th>Inn / Over</th>
                            <th>Pick</th>
                            <th>Actual</th>
                            <th>Result</th>
                          </tr>
                        </thead>
                        <tbody>
                          {match.picks.map((p) => (
                            <tr key={`${match.cycleId}-${p.innings}-${p.over}`}>
                              <td>
                                Inn {p.innings} · Over {p.over}
                              </td>
                              <td>{p.bucket}</td>
                              <td>{p.runs !== undefined ? `${p.runs} runs` : '—'}</td>
                              <td className={p.points ? 'hitCell' : ''}>
                                {p.status === 'scored'
                                  ? `+${p.points ?? 0} pts`
                                  : p.status === 'void'
                                    ? 'Void'
                                    : 'Open'}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>

                      <div className="historyHighlights">
                        {!hl?.items && (
                          <button
                            className="more"
                            disabled={hl?.loading}
                            onClick={() => void loadHighlights(match.cycleId)}
                          >
                            <Target size={15} />{' '}
                            {hl?.loading ? 'Loading AI highlights…' : 'Show AI highlights'}
                          </button>
                        )}
                        {hl?.error && <small role="alert">Could not load highlights.</small>}
                        {hl?.items && hl.items.length === 0 && (
                          <small>No AI highlights saved for this match.</small>
                        )}
                        {hl?.items?.map((s) => (
                          <div key={s.innings} className="hlGroup">
                            <small>Innings {s.innings} AI highlights</small>
                            {s.lines.map((line) => (
                              <p key={line}>{line}</p>
                            ))}
                          </div>
                        ))}
                      </div>
                    </div>
                  </details>
                );
              })}
            </div>

            {nextCursor !== null && (
              <button
                className="more"
                disabled={queryRes.isFetching}
                onClick={() => setCursor(nextCursor)}
              >
                <ChevronDown size={16} />{' '}
                {queryRes.isFetching ? 'Loading…' : 'Load earlier matches'}
              </button>
            )}
          </>
        )}
      </section>
    </main>
  );
}
