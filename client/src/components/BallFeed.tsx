import { Ball } from "../types";

interface Props {
  balls: Ball[];
  commentary: Record<number, string>;
}

function summary(b: Ball): string {
  if (b.wicket) return `WICKET! ${b.wicket.player} ${b.wicket.how}${b.wicket.fielder ? `, ${b.wicket.fielder}` : ""}`;
  if (b.extra === "wd") return `Wide +${b.extraRuns}`;
  if (b.extra === "nb") return `No ball${b.runs ? ` ${b.runs}` : ""} +${b.extraRuns}`;
  if (b.extra === "bye") return `Bye +${b.extraRuns}`;
  if (b.extra === "legbye") return `Leg bye +${b.extraRuns}`;
  if (b.runs === 0) return "Dot";
  if (b.runs === 4) return "FOUR!";
  if (b.runs === 6) return "SIX!";
  return `${b.runs} run${b.runs > 1 ? "s" : ""}`;
}

/**
 * Ball-by-ball feed, newest first. role="log" gives it implicit aria-live
 * polite semantics so new deliveries are announced (M7).
 */
export default function BallFeed({ balls, commentary }: Props) {
  const newestFirst = [...balls].reverse();

  return (
    <section aria-labelledby="feed-heading" className="rounded-xl bg-panel p-4 ring-1 ring-line">
      <div className="flex items-center justify-between">
        <h2 id="feed-heading" className="text-sm font-semibold uppercase tracking-wide text-slate-400">
          Ball feed
        </h2>
        <span className="text-xs text-slate-500">{balls.length} balls</span>
      </div>

      {balls.length === 0 ? (
        <p role="status" className="mt-6 text-center text-sm text-slate-500">
          No deliveries yet - the first ball is on its way…
        </p>
      ) : (
        <ol role="log" aria-live="polite" aria-relevant="additions" className="mt-3 max-h-[60vh] space-y-1.5 overflow-y-auto pr-1">
          {newestFirst.map((b) => (
            <li
              key={b.seq}
              className={`flex items-baseline gap-2 rounded-md px-2 py-1.5 text-sm ${
                b.wicket ? "bg-wicket/10 ring-1 ring-wicket/40" : "bg-pitch/60"
              }`}
            >
              <span className="w-14 shrink-0 text-xs tabular-nums text-slate-500">
                {b.over}.{b.ballInOver}
              </span>
              <span className={`font-semibold ${b.wicket ? "text-wicket" : b.runs === 4 || b.runs === 6 ? "text-six" : "text-slate-200"}`}>
                {summary(b)}
              </span>
              <span className="truncate text-xs text-slate-500">
                {b.bowler} to {b.batsman}
              </span>
            </li>
          ))}
        </ol>
      )}

      {balls.length > 0 && newestFirst[0] && commentary[newestFirst[0].seq] && (
        <p className="mt-3 border-l-2 border-accent pl-2 text-sm italic text-slate-300" aria-label="Commentary">
          “{commentary[newestFirst[0].seq]}”
        </p>
      )}
    </section>
  );
}
