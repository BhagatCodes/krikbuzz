import { MatchState, Ball } from "../types";

function lastDescription(b: Ball): string {
  if (b.wicket) return `WICKET - ${b.wicket.player} ${b.wicket.how}${b.wicket.fielder ? ` (${b.wicket.fielder})` : ""}`;
  if (b.extra === "wd") return `Wide, +${b.extraRuns}`;
  if (b.extra === "nb") return `No ball, ${b.runs ? `${b.runs} off the bat` : ""} +${b.extraRuns}`;
  if (b.extra === "bye") return `Bye, +${b.extraRuns}`;
  if (b.extra === "legbye") return `Leg bye, +${b.extraRuns}`;
  if (b.runs === 0) return "Dot ball";
  if (b.runs === 4) return "FOUR";
  if (b.runs === 6) return "SIX";
  return `${b.runs} run${b.runs > 1 ? "s" : ""}`;
}

interface Props {
  match: MatchState;
  balls: Ball[];
  status: string;
}

/**
 * Live scoreboard. The score block is an aria-live region so screen readers
 * announce updates without stealing focus (M7).
 */
export default function Scoreboard({ match, balls, status }: Props) {
  const last = balls.length > 0 ? balls[balls.length - 1] : null;
  const striker = last && last.gameNo === match.gameNo ? last.batsman : match.striker;
  const nonStriker = last && last.gameNo === match.gameNo ? last.nonStriker : match.nonStriker;
  const bowler = last && last.gameNo === match.gameNo ? last.bowler : match.bowler;

  const statusLabel =
    status === "live" ? "LIVE" : status === "reconnecting" ? "RECONNECTING" : status === "connecting" ? "CONNECTING" : status.toUpperCase();

  return (
    <section aria-labelledby="scoreboard-heading" className="rounded-xl bg-panel p-4 ring-1 ring-line">
      <div className="flex items-start justify-between gap-2">
        <div>
          <h2 id="scoreboard-heading" className="text-sm font-semibold uppercase tracking-wide text-slate-400">
            {match.title}
          </h2>
          <p className="text-xs text-slate-500">
            {match.venue} · Game {match.gameNo}
          </p>
        </div>
        <span
          className={`rounded-full px-2 py-0.5 text-xs font-bold ${
            statusLabel === "LIVE" ? "bg-green-500/15 text-green-400" : "bg-amber-500/15 text-amber-400"
          }`}
          role="status"
        >
          {statusLabel}
        </span>
      </div>

      {/* aria-live: every score change is announced politely */}
      <div aria-live="polite" aria-atomic="true" className="mt-3">
        <p className="text-5xl font-black tabular-nums tracking-tight">
          {match.score.runs}
          <span className="text-slate-500">/</span>
          {match.score.wickets}
        </p>
        <p className="mt-1 text-sm text-slate-300">
          <span className="font-semibold">{match.overs}</span> overs
          <span className="mx-2 text-slate-600">|</span>
          RR <span className="font-semibold tabular-nums">{match.runRate.toFixed(2)}</span>
          <span className="mx-2 text-slate-600">|</span>
          {match.teams.batting} batting
        </p>
      </div>

      {match.inningsDone && (
        <p className="mt-2 rounded-md bg-accent/10 px-2 py-1 text-xs text-accent">Innings complete - next game starting…</p>
      )}
      {match.paused && <p className="mt-2 rounded-md bg-amber-500/10 px-2 py-1 text-xs text-amber-400">Play paused</p>}

      <dl className="mt-4 grid grid-cols-3 gap-3 text-sm">
        <div>
          <dt className="text-xs text-slate-500">Striker</dt>
          <dd className="font-semibold">{striker}</dd>
        </div>
        <div>
          <dt className="text-xs text-slate-500">Non-striker</dt>
          <dd className="font-semibold">{nonStriker}</dd>
        </div>
        <div>
          <dt className="text-xs text-slate-500">Bowler</dt>
          <dd className="font-semibold">{bowler}</dd>
        </div>
      </dl>

      <p className="mt-3 text-xs text-slate-500">
        {match.lastCompletedOver >= 0
          ? `Over ${match.lastCompletedOver + 1} total: ${match.lastOverRuns} runs`
          : "First over in progress"}
        <span className="mx-2 text-slate-600">|</span>
        Next over open for predictions: <span className="font-semibold text-accent">{match.openOver + 1}</span>
      </p>
      {last && (
        <p className="mt-2 rounded-md bg-pitch px-2 py-1 text-xs text-slate-300">
          Last ball: {lastDescription(last)}
        </p>
      )}
    </section>
  );
}
