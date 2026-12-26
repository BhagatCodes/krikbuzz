import { LeaderboardEntry } from "../types";

interface Props {
  entries: LeaderboardEntry[];
  gameNo: number;
}

/**
 * Live points table (M4). Fed by REST on load and by the `leaderboard`
 * WS envelope whenever any fan predicts or an over is scored.
 */
export default function LeaderboardPanel({ entries, gameNo }: Props) {
  const leader = entries[0];

  return (
    <section aria-labelledby="leaderboard-heading" className="rounded-xl bg-panel p-4 ring-1 ring-line">
      <div className="flex items-center justify-between gap-2">
        <h2 id="leaderboard-heading" className="text-sm font-semibold uppercase tracking-wide text-slate-400">
          Leaderboard
        </h2>
        <span className="rounded-full bg-pitch px-2 py-0.5 text-[10px] font-semibold text-slate-400 ring-1 ring-line">
          Game {gameNo}
        </span>
      </div>

      {/* Announce the current leader without spamming every table change. */}
      <p role="status" aria-live="polite" className="mt-2 text-xs text-slate-500">
        {leader ? (
          <>
            Leading: <span className="font-semibold text-accent">{leader.name}</span> with{" "}
            <span className="tabular-nums">{leader.points}</span> points
          </>
        ) : (
          "No predictions yet"
        )}
      </p>

      {entries.length === 0 ? (
        <div className="mt-3 rounded-lg bg-pitch px-3 py-6 text-center">
          <p className="text-sm text-slate-400">The leaderboard is empty.</p>
          <p className="mt-1 text-xs text-slate-500">Predict the next over to get on the board.</p>
        </div>
      ) : (
        <ol className="mt-3 divide-y divide-line">
          {entries.map((e, i) => (
            <li key={e.userId} className="flex items-center gap-3 py-2 text-sm">
              <span
                aria-hidden="true"
                className={`w-6 shrink-0 text-center text-xs font-bold tabular-nums ${
                  i === 0 ? "text-six" : i === 1 ? "text-slate-300" : i === 2 ? "text-amber-600" : "text-slate-500"
                }`}
              >
                {i + 1}
              </span>
              <span className="min-w-0 flex-1 truncate font-medium text-slate-200" title={e.name}>
                {e.name}
              </span>
              <span className="shrink-0 text-xs text-slate-500">
                {e.exact}/{e.predictions} exact
              </span>
              <span className="w-12 shrink-0 text-right font-bold tabular-nums text-accent">{e.points}</span>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
