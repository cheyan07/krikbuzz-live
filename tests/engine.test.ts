import { describe, it, expect } from 'vitest';
import {
  initial,
  apply,
  generate,
  seeded,
  overs,
  rate,
  situation,
  windowFor,
  type Outcome,
} from '../packages/cricket-engine/index.js';
function play(...outcomes: Outcome[]) {
  return outcomes.reduce((g, o) => apply(g, o).state, initial());
}
const dot = { kind: 'bat', runs: 0 } as const;
const single = { kind: 'bat', runs: 1 } as const;
const wicket = { kind: 'wicket' } as const;
const wide = { kind: 'wide' } as const;
const repeat = (n: number, o: Outcome) => Array<Outcome>(n).fill(o);
describe('T20', () => {
  it('displays overs independently from rate', () => {
    expect(overs(17)).toBe('2.5');
    expect(overs(18)).toBe('3.0');
    expect(rate(23, 0)).toBe(0);
    expect(rate(24, 18)).toBe(8);
  });
  it('extras and free hit survive a wide', () => {
    const g = play({ kind: 'no-ball', runs: 4 }, wide);
    const first = g.innings[0];
    expect(first).toMatchObject({ freeHit: true, legalBallCount: 0, total: 6 });
    expect(first.batting[0].runs).toBe(4);
    expect(() => apply(g, wicket)).toThrow();
    const i = apply(apply(g, { kind: 'bye', runs: 1 }).state, { kind: 'leg-bye', runs: 2 }).state
      .innings[0];
    expect(i).toMatchObject({ freeHit: false, striker: 1, total: 9, legalBallCount: 2 });
    expect(i.bowling[10].runs).toBe(6);
  });
  it('rotates twice for sixth-ball single, replaces dismissed striker', () => {
    const g = play(...repeat(5, dot), single);
    expect(g.innings[0].striker).toBe(0);
    const { state, delivery } = apply(g, wicket);
    expect(state.innings[0]).toMatchObject({ striker: 2, wickets: 1, partnership: 0 });
    expect(delivery.bowler).toBe(g.innings[0].bowling[9].name);
    expect(state.innings[0].falls[0].overs).toBe('1.1');
  });
  it('opens the first over, then locks on wide', () => {
    expect(windowFor(initial()).over).toBe(1);
    expect(windowFor(play(wide)).over).toBe(2);
    expect(windowFor(play(...repeat(115, dot)))).toEqual({ cycleId: 1, innings: 2, over: 1 });
  });
  it('all out, chase and restart', () => {
    const g = play(...repeat(10, wicket), dot);
    expect(situation(g)).toMatchObject({ remaining: 119, needed: 1, required: 6 / 119 });
    const end = apply(g, { kind: 'no-ball', runs: 4 });
    expect(end.delivery.runs).toBe(1);
    expect(end.state.result).toContain('won');
    expect(apply(end.state, dot).state.cycleId).toBe(2);
  });
  it('tie and defending win', () => {
    expect(play(...repeat(240, dot)).result).toBe('Match tied');
    expect(play(single, ...repeat(20, wicket)).result).toContain('won by 1');
  });
  it('seeded loops conserve runs, wickets and bowler quota', () => {
    const random = seeded(45);
    let game = initial();
    for (let n = 0; n < 1200; n++) {
      game = apply(game, generate(game, random)).state;
      const i = game.innings.at(-1)!;
      expect(i.total).toBe(
        i.batting.reduce((s, p) => s + p.runs, 0) +
          Object.values(i.extras).reduce((a, b) => a + b, 0),
      );
      expect(i.wickets).toBe(i.falls.length);
      expect(i.bowling.every((b) => b.balls <= 24)).toBe(true);
    }
    expect(game.cycleId).toBeGreaterThan(4);
  });
});

describe('winning run, Law 16.6', () => {
  const cases: [number, Outcome, number, number, number][] = [
    [1, { kind: 'bat', runs: 3 }, 1, 1, 1],
    [2, { kind: 'bat', runs: 3 }, 2, 2, 2],
    [1, { kind: 'bat', runs: 4 }, 4, 4, 4],
    [2, { kind: 'bat', runs: 6 }, 6, 6, 6],
    [1, { kind: 'bye', runs: 3 }, 1, 0, 0],
    [2, { kind: 'leg-bye', runs: 3 }, 2, 0, 0],
    [1, { kind: 'bye', runs: 4 }, 4, 0, 0],
    [1, wide, 1, 0, 1],
    [1, { kind: 'no-ball', runs: 6 }, 1, 0, 1],
    [2, { kind: 'no-ball', runs: 3 }, 2, 1, 2],
    [2, { kind: 'no-ball', runs: 4 }, 5, 4, 5],
  ];
  for (const [need, shot, credit, bat, charged] of cases)
    it('need ' + need + ' ' + JSON.stringify(shot), () => {
      const game = play(...repeat(need - 1, single), ...repeat(10, wicket));
      const { state, delivery } = apply(game, shot);
      const inn = state.innings[1];
      const legal = Number(!['wide', 'no-ball'].includes(shot.kind));
      expect(delivery).toMatchObject({
        bat,
        runs: credit,
        total: credit,
        overRuns: credit,
        inningsEnd: true,
        legalBallCount: legal,
      });
      expect(inn.batting[0]).toMatchObject({
        runs: bat,
        fours: Number(bat === 4),
        sixes: Number(bat === 6),
        balls: Number(shot.kind !== 'wide'),
      });
      expect(inn.bowling[10]).toMatchObject({ runs: charged, balls: legal });
      expect(inn.overs[0].runs).toBe(credit);
      expect(Object.values(inn.extras).reduce((a, b) => a + b, 0)).toBe(credit - bat);
      expect(state.result).toMatch(/won by 10 wickets/);
    });
});

it('audit seed 53: no non-boundary chase can overrun the target in 25000 deliveries', () => {
  let x = initial();
  const random = seeded(53);
  for (let n = 0; n < 25000; n++) {
    const shot = generate(x, random);
    x = apply(x, shot).state;
    if (
      x.innings.length === 2 &&
      (!('runs' in shot) || shot.runs < 4) &&
      x.innings[1].total > x.innings[0].total + 1
    )
      throw Error('Excess winning runs at delivery ' + n);
  }
  expect(x.cycleId).toBeGreaterThan(50);
}, 60000);
