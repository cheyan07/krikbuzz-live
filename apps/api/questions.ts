import { z } from 'zod';
import { situation, teams, overs, type Game } from '../../packages/cricket-engine/index.js';
import { infer } from '../../packages/shared/ai.js';
export const refusal = "I can't answer that from the available match data.";
const rules = {
  bowlerWickets: /how many wickets (?:did|has) ([a-z]+(?: [a-z]+)?) (?:take|taken)/,
  needed: /how many runs (?:are )?(?:required|needed)/,
  wickets: /how many wickets(?: have fallen| down)?|wickets fallen/,
  lastWicket: /(?:who took |what was )?(?:the )?last (?:wicket|dismissal)/,
  sixes: /(?:who (?:has )?(?:hit|scored) (?:the )?)?most (?:sixes|6s)/,
  boundaries: /(?:total |how many )?(?:sixes|6s|fours|4s|boundaries)(?: have been hit| so far)?/,
  economical:
    /(?:who (?:is|has) )?(?:the )?(?:most economical bowler|lowest economy|best economy)(?: rate)?/,
  over: /(?:what was the score in |what happened in |summary of |(?:how many )?runs (?:came )?in )?(?:the )?(?:over \d+|\d+(?:st|nd|rd|th) over|first over)/,
  previous:
    /(?:what happened in |summary of |(?:how many )?runs (?:came )?in )?(?:the )?(?:last|previous) over/,
  required: /(?:required (?:run )?rate|asking rate)/,
  remaining: /(?:how many )?balls (?:are )?(?:remaining|left)|remaining balls/,
  top: /(?:who (?:is |has (?:scored )?))?(?:the )?(?:top (?:run )?scorer|most runs|highest scorer)/,
  bowling: /(?:who (?:has |took |has taken ))?(?:the )?(?:best bowling(?: figures)?|most wickets)/,
  partnership: /(?:current )?partnership/,
  rate: /(?:current )?(?:run rate|crr)/,
  result: /match result|who won(?: the match)?|result of the match/,
  player:
    /(?:how many runs (?:has|did) ([a-z]+(?: [a-z]+)?) score[d]?|(?:runs (?:for|by)|runs scored by) ([a-z]+(?: [a-z]+)?)|([a-z]+(?: [a-z]+)?)'s (?:score|runs))/,
  score: /(?:current |match |live )?(?:score|total)(?: now)?/,
};
export type Intent = keyof typeof rules;
const normalized = (q: string) =>
  q
    .toLowerCase()
    .trim()
    .replace(/\s+/g, ' ')
    .replace(/[?.!]$/, '')
    .replace(/^(?:what is |what's |tell me )(?:the )?/, '');
function parse(key: Intent, q: string) {
  return new RegExp('^(?:' + rules[key].source + ')$').exec(normalized(q));
}
function entity(k: Intent) {
  return k === 'player' || k === 'bowlerWickets';
}
function player(q: string, key: Intent = 'player') {
  const name = parse(key, q)?.slice(1).find(Boolean);
  if (!name) return;
  const names = teams
    .flatMap((t) => t.players)
    .filter((n) => n.toLowerCase() === name || n.toLowerCase().split(' ').includes(name));
  return names.length === 1 ? names[0] : undefined;
}
export function classify(question: string): Intent | undefined {
  return (Object.keys(rules) as Intent[]).find(
    (k) => parse(k, question) && (!entity(k) || player(question, k)),
  );
}
export function answer(game: Game, key: Intent, question: string) {
  const { current: i, remaining, required, rr } = situation(game);
  const batters = game.innings.flatMap((inn) =>
    inn.batting.filter(
      (b, index) => b.balls || b.runs || index === inn.striker || index === inn.partner,
    ),
  );
  const bowlers = game.innings.flatMap((inn) => inn.bowling.filter((b) => b.balls || b.runs));
  switch (key) {
    case 'score':
      return (
        teams[i.team].name +
        ' ' +
        i.total +
        '/' +
        i.wickets +
        ' in ' +
        overs(i.legalBallCount) +
        ' overs. ' +
        game.result
      );
    case 'needed': {
      const { needed, target } = situation(game);
      return target === null || i.complete ? 'There is no active chase.' : needed + ' runs needed.';
    }
    case 'bowlerWickets': {
      const bowler = bowlers.find((b) => b.name === player(question, key));
      return bowler
        ? bowler.name +
            ' has taken ' +
            bowler.wickets +
            (bowler.wickets === 1 ? ' wicket.' : ' wickets.')
        : refusal;
    }
    case 'wickets':
      return i.wickets + ' wickets have fallen this innings.';
    case 'remaining':
      return remaining + ' balls left in this innings.';
    case 'rate':
      return 'Current run rate: ' + rr.toFixed(2) + '.';
    case 'required':
      return required === null
        ? 'There is no active chase.'
        : 'Required rate: ' + required.toFixed(2) + ' runs per over.';
    case 'partnership':
      return i.complete
        ? 'The innings is complete.'
        : 'Current partnership: ' + i.partnership + ' runs.';
    case 'lastWicket': {
      const f = i.falls.at(-1);
      return f
        ? f.bowler + ' dismissed ' + f.player + ' at ' + f.score + '.'
        : 'No wicket this innings.';
    }
    case 'previous': {
      const n = Math.floor(i.legalBallCount / 6);
      const o = i.overs[n - 1];
      return o
        ? 'Over ' +
            n +
            ': ' +
            o.runs +
            ' runs, ' +
            o.wickets +
            ' wickets (' +
            o.chips.join(', ') +
            ').'
        : 'No completed over this innings.';
    }
    case 'over': {
      const n = /first over/i.test(question) ? 1 : Number(/\d+/.exec(question)?.[0] ?? 0);
      if (!Number.isInteger(n) || n < 1 || n > 20) return refusal;
      const o = i.overs[n - 1];
      return o
        ? 'Over ' +
            n +
            ': ' +
            o.runs +
            ' runs, ' +
            o.wickets +
            ' wickets (' +
            o.chips.join(', ') +
            ').'
        : 'Over ' + n + ' has not been bowled yet.';
    }
    case 'boundaries': {
      const fours = i.batting.reduce((s, b) => s + b.fours, 0);
      const sixes = i.batting.reduce((s, b) => s + b.sixes, 0);
      if (/six|6s/i.test(question)) return sixes + ' sixes this innings.';
      if (/four|4s/i.test(question)) return fours + ' fours this innings.';
      return fours + sixes + ' boundaries (' + fours + ' fours, ' + sixes + ' sixes) this innings.';
    }
    case 'result':
      return game.result || 'Match is in progress.';
    case 'economical': {
      const bowled = bowlers.filter((b) => b.balls > 0);
      if (!bowled.length) return 'No legal deliveries bowled yet.';
      const min = Math.min(...bowled.map((b) => b.runs / b.balls));
      const best = bowled.filter((b) => Math.abs(b.runs / b.balls - min) < 1e-9);
      return (
        best.map((b) => b.name).join(', ') + ': economy ' + (min * 6).toFixed(2) + ' runs per over.'
      );
    }
    case 'player': {
      const matches = batters.filter((b) => b.name === player(question));
      return matches.length === 1
        ? matches[0].name + ' has ' + matches[0].runs + ' runs.'
        : refusal;
    }
    case 'top':
    case 'sixes': {
      const field = key === 'top' ? 'runs' : 'sixes';
      const best = Math.max(0, ...batters.map((b) => b[field]));
      if (!best) return 'No ' + field + ' credited to a batter yet.';
      return (
        batters
          .filter((b) => b[field] === best)
          .map((b) => b.name)
          .join(', ') +
        ': ' +
        best +
        ' ' +
        field +
        '.'
      );
    }
    case 'bowling': {
      const best = bowlers.sort((a, b) => b.wickets - a.wickets || a.runs - b.runs)[0];
      return best
        ? bowlers
            .filter((b) => b.wickets === best.wickets && b.runs === best.runs)
            .map((b) => b.name)
            .join(', ') +
            ': ' +
            best.wickets +
            '/' +
            best.runs +
            '.'
        : 'No bowling figures yet.';
    }
  }
}
export async function ask(game: Game, question: string) {
  const key = classify(question);
  if (!key) return refusal;
  const result = await infer(
    'intent',
    { text: question },
    z
      .object({
        intent: z.enum([...Object.keys(rules), 'unsupported']),
        player: z.string().optional(),
      })
      .strict(),
  ).catch(() => null);
  // Explicit deterministic fallback for narrow supported questions during provider outages.
  if (result) {
    if (result.intent !== key) return refusal;
    const parameter = result.player?.toLowerCase().trim() ?? '';
    if (entity(key) ? parameter !== parse(key, question)?.slice(1).find(Boolean) : !!parameter)
      return refusal;
  }
  return answer(game, key, question);
}
