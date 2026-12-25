export const teams = [
  {
    name: 'Mumbai Mavericks',
    code: 'MUM',
    players: [
      'Arjun Rao',
      'Neel Shah',
      'Kabir Das',
      'Dev Patel',
      'Manav Joshi',
      'Anil Singh',
      'Rohan Jain',
      'Nakul Pal',
      'Yash Khan',
      'Adil Roy',
      'Harsh Gupta',
    ],
  },
  {
    name: 'Delhi Falcons',
    code: 'DEL',
    players: [
      'Ishan Verma',
      'Veer Saini',
      'Rahul Sen',
      'Tushar Gill',
      'Aman Ali',
      'Aryan Dev',
      'Ravi Yadav',
      'Sameer Lal',
      'Karan Bose',
      'Varun Mehta',
      'Raj Kumar',
    ],
  },
];
type Runs = 0 | 1 | 2 | 3 | 4 | 6;
export type Outcome =
  | { kind: 'bat' | 'no-ball'; runs: Runs }
  | { kind: 'bye' | 'leg-bye'; runs: 1 | 2 | 3 | 4 }
  | { kind: 'wide' | 'wicket' };
export const overs = (count: number) => Math.floor(count / 6) + '.' + (count % 6);
export const rate = (runs: number, balls: number) => (balls > 0 ? (runs * 6) / balls : 0);
export function innings(team: number) {
  return {
    team,
    total: 0,
    wickets: 0,
    legalBallCount: 0,
    striker: 0,
    partner: 1,
    freeHit: false,
    partnership: 0,
    extras: { wide: 0, 'no-ball': 0, bye: 0, 'leg-bye': 0 },
    batting: teams[team].players.map((name) => ({
      name,
      runs: 0,
      balls: 0,
      fours: 0,
      sixes: 0,
      out: false,
    })),
    bowling: teams[1 - team].players.map((name) => ({ name, runs: 0, balls: 0, wickets: 0 })),
    falls: [] as { score: number; player: string; overs: string; bowler: string }[],
    overs: [] as { runs: number; wickets: number; chips: string[] }[],
    complete: false,
  };
}
export type Innings = ReturnType<typeof innings>;
export const initial = (cycleId = 1) => ({ cycleId, innings: [innings(0)], result: '' });
export type Game = ReturnType<typeof initial>;
export function situation(game: Game) {
  const current = game.innings.at(-1)!;
  const target = current.team === 1 ? game.innings[0].total + 1 : null;
  const remaining = current.complete ? 0 : 120 - current.legalBallCount;
  const needed = target === null ? null : Math.max(0, target - current.total);
  return {
    current,
    target,
    remaining,
    needed,
    rr: rate(current.total, current.legalBallCount),
    required: needed === null || !remaining ? null : rate(needed, remaining),
  };
}
export function nextGame(game: Game) {
  if (game.result) return initial(game.cycleId + 1);
  if (game.innings[0].complete && game.innings.length === 1)
    return { ...game, innings: [...game.innings, innings(1)] };
  return game;
}
export function windowFor(game: Game) {
  const next = nextGame(game);
  const i = next.innings.at(-1)!;
  const over = i.overs.length + 1;
  if (over === 21)
    return { cycleId: next.cycleId + i.team, innings: i.team === 0 ? 2 : 1, over: 1 };
  return { cycleId: next.cycleId, innings: i.team + 1, over };
}
export function apply(game: Game, outcome: Outcome) {
  const state = structuredClone(nextGame(game));
  const { current: i, target } = situation(state);
  const over = Math.floor(i.legalBallCount / 6) + 1;
  const batter = i.batting[i.striker],
    bowler = i.bowling[10 - ((over - 1) % 5)];
  const { kind } = outcome;
  if (i.freeHit && kind === 'wicket') throw Error('Cannot bowl a batter out on a free hit');
  const legal = kind !== 'wide' && kind !== 'no-ball';
  // Law 16.6: a penalty can win before the shot. Otherwise a boundary
  // earns its full allowance, but running ends at the first winning run.
  // The simulator represents 4/6 as boundaries and 1–3 as completed runs.
  const proposed = 'runs' in outcome ? outcome.runs : 0;
  const needed = target === null ? Infinity : Math.max(0, target - i.total - Number(!legal));
  const running = needed === 0 ? 0 : proposed >= 4 ? proposed : Math.min(proposed, needed);
  const bat = kind === 'bat' || kind === 'no-ball' ? running : 0;
  const runs = running + Number(!legal);
  const wicket = kind === 'wicket';
  const label = wicket
    ? 'W'
    : kind === 'wide'
      ? 'Wd'
      : kind === 'no-ball'
        ? running + 'Nb'
        : kind === 'bye'
          ? running + 'B'
          : kind === 'leg-bye'
            ? running + 'Lb'
            : String(bat);
  const ball = (i.legalBallCount % 6) + 1;
  const entry = (i.overs[over - 1] ??= { runs: 0, wickets: 0, chips: [] });
  entry.runs += runs;
  entry.wickets += Number(wicket);
  entry.chips.push(label);
  i.total += runs;
  i.partnership += runs;
  if (kind !== 'bat' && kind !== 'wicket') i.extras[kind] += runs - bat;
  batter.runs += bat;
  batter.balls += Number(kind !== 'wide');
  batter.fours += Number(bat === 4);
  batter.sixes += Number(bat === 6);
  bowler.runs += bat + Number(!legal);
  bowler.balls += Number(legal);
  i.legalBallCount += Number(legal);
  i.freeHit = kind === 'no-ball' || (!legal && i.freeHit);
  if (wicket) {
    i.wickets++;
    bowler.wickets++;
    batter.out = true;
    i.partnership = 0;
    i.falls.push({
      score: i.total,
      player: batter.name,
      overs: overs(i.legalBallCount),
      bowler: bowler.name,
    });
    if (i.wickets < 10) i.striker = i.wickets + 1;
  }
  const overEnd = legal && ball === 6;
  if (Boolean(running % 2) !== overEnd) [i.striker, i.partner] = [i.partner, i.striker];
  i.complete =
    i.wickets === 10 || i.legalBallCount === 120 || (target !== null && i.total >= target);
  if (i.complete && target !== null) {
    const margin = target - 1 - i.total;
    state.result =
      margin < 0
        ? teams[1].name + ' won by ' + (10 - i.wickets) + ' wickets'
        : margin === 0
          ? 'Match tied'
          : teams[0].name + ' won by ' + margin + ' runs';
  }
  const delivery = {
    cycleId: state.cycleId,
    innings: i.team + 1,
    over,
    ball,
    legal,
    kind,
    runs,
    bat,
    label,
    batter: batter.name,
    bowler: bowler.name,
    total: i.total,
    wickets: i.wickets,
    legalBallCount: i.legalBallCount,
    overEnd,
    inningsEnd: i.complete,
    overRuns: entry.runs,
  };
  return { state, delivery };
}
export type Delivery = ReturnType<typeof apply>['delivery'];
export function generate(game: Game, random = Math.random): Outcome {
  const n = random();
  if (n < 0.035) return { kind: 'wide' };
  if (n < 0.055) return { kind: 'no-ball', runs: random() < 0.8 ? 0 : 4 };
  if (n < 0.07) return { kind: 'bye', runs: 1 };
  if (n < 0.095) return { kind: 'leg-bye', runs: 1 };
  if (n < 0.14 && !nextGame(game).innings.at(-1)!.freeHit) return { kind: 'wicket' };
  return {
    kind: 'bat',
    runs: n < 0.42 ? 0 : n < 0.74 ? 1 : n < 0.835 ? 2 : n < 0.845 ? 3 : n < 0.95 ? 4 : 6,
  };
}
export function seeded(seed: number) {
  return () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  };
}
