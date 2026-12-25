import { Bar, Line, ComposedChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { teams, type Game } from '../../packages/cricket-engine/index.js';
export default function Charts({ game }: { game: Game }) {
  return game.innings.map((i) => {
    let total = 0;
    const rows = i.overs.map((o, j) => ({ ...o, over: j + 1, total: (total += o.runs) }));
    return (
      <section className="card padded" key={i.team}>
        <h2>{teams[i.team].name}</h2>
        <p>Runs per over · Total progression · Wickets</p>
        {!rows.length ? (
          <p>Scoring chart appears after the first completed delivery.</p>
        ) : (
          <ResponsiveContainer width="100%" height={230}>
            <ComposedChart data={rows}>
              <XAxis dataKey="over" stroke="#acbbcc" />
              <YAxis width={30} stroke="#acbbcc" />
              <YAxis width={35} yAxisId="total" orientation="right" stroke="#acbbcc" />
              <Tooltip contentStyle={{ backgroundColor: '#101c2b' }} />
              <Bar dataKey="runs" fill="#52e5af" />
              <Bar dataKey="wickets" fill="#ff8291" />
              <Line yAxisId="total" dataKey="total" stroke="#8bbcff" />
            </ComposedChart>
          </ResponsiveContainer>
        )}
        <p>
          {i.batting.reduce((s, b) => s + b.fours, 0)} fours ·{' '}
          {i.batting.reduce((s, b) => s + b.sixes, 0)} sixes · {i.wickets} wickets
        </p>
      </section>
    );
  });
}
