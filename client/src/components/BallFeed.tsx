import { useEffect, useRef, useState } from "react";
import { Ball, CommentaryItem } from "../types";
import { cancelSpeech, speak, speechSupported } from "../speech";

interface Props {
  balls: Ball[];
  commentary: Record<number, CommentaryItem>;
}

const SPEAK_KEY = "krikbuzz_speak";
/** Commentary is async - give it a moment before falling back to the ball text. */
const COMMENTARY_WAIT_MS = 800;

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

/** Spoken when commentary has not arrived yet. */
function describe(b: Ball): string {
  return `${b.over}.${b.ballInOver}. ${summary(b)}. ${b.batsman} facing ${b.bowler}.`;
}

/**
 * Ball-by-ball feed, newest first. role="log" gives it implicit aria-live
 * polite semantics so new deliveries are announced (M7).
 *
 * Optional voice read-out reads each new ball ONCE - preferring the AI
 * commentary when it lands within COMMENTARY_WAIT_MS, otherwise the local
 * description. It is opt-in and remembered, and never queues: a slow
 * utterance is replaced rather than piling up behind the feed.
 */
export default function BallFeed({ balls, commentary }: Props) {
  const newestFirst = [...balls].reverse();
  // Commentary arrives asynchronously (LLM) - show the newest ball that has
  // some, rather than only the very newest ball.
  const withCommentary = newestFirst.find((b) => Boolean(commentary[b.seq]));

  const supported = speechSupported();
  const [speaking, setSpeaking] = useState(() => {
    if (!supported) return false;
    try {
      return localStorage.getItem(SPEAK_KEY) === "1";
    } catch {
      return false;
    }
  });
  const spokenRef = useRef<number | null>(null);

  // Remember the choice; silence immediately when it is switched off.
  useEffect(() => {
    try {
      localStorage.setItem(SPEAK_KEY, speaking ? "1" : "0");
    } catch {
      /* private mode / storage disabled */
    }
    if (!speaking) cancelSpeech();
  }, [speaking]);

  // Read each new ball exactly once.
  useEffect(() => {
    if (!speaking) return;
    const newest = balls[balls.length - 1];
    if (!newest || spokenRef.current === newest.seq) return;

    const timer = window.setTimeout(() => {
      if (spokenRef.current === newest.seq) return;
      spokenRef.current = newest.seq;
      if (document.hidden) return; // never talk over a background tab
      const line = commentary[newest.seq]?.text ?? describe(newest);
      speak(line);
    }, COMMENTARY_WAIT_MS);

    return () => window.clearTimeout(timer);
  }, [balls, commentary, speaking]);

  function toggleSpeaking() {
    if (!supported) return;
    if (!speaking) spokenRef.current = null; // announce the current ball right away
    setSpeaking(!speaking);
  }

  return (
    <section aria-labelledby="feed-heading" className="rounded-xl bg-panel p-4 ring-1 ring-line">
      <div className="flex items-center justify-between gap-2">
        <h2 id="feed-heading" className="text-sm font-semibold uppercase tracking-wide text-slate-400">
          Ball feed
        </h2>
        <div className="flex items-center gap-2">
          <span className="text-xs text-slate-500">{balls.length} balls</span>
          <button
            type="button"
            aria-pressed={speaking}
            disabled={!supported}
            title={
              supported
                ? speaking
                  ? "Stop reading new balls aloud"
                  : "Read new balls aloud"
                : "Speech is not supported in this browser"
            }
            onClick={toggleSpeaking}
            className={`rounded px-2 py-1 text-[11px] font-semibold ring-1 transition focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent disabled:cursor-not-allowed disabled:opacity-40 ${
              speaking
                ? "bg-accent/15 text-accent ring-accent"
                : "bg-pitch text-slate-400 ring-line hover:text-slate-200"
            }`}
          >
            {speaking ? "Reading" : "Read aloud"}
          </button>
        </div>
      </div>

      {balls.length === 0 ? (
        <p role="status" className="mt-6 text-center text-sm text-slate-500">
          No deliveries yet - the first ball is on its way…
        </p>
      ) : (
        <ol
          role="log"
          aria-live="polite"
          aria-relevant="additions"
          tabIndex={0}
          aria-label="Ball by ball deliveries"
          className="mt-3 max-h-[60vh] space-y-1.5 overflow-y-auto pr-1 focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent"
        >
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

      {withCommentary && (
        <p className="mt-3 border-l-2 border-accent pl-2 text-sm italic text-slate-300" aria-label="Commentary">
          “{commentary[withCommentary.seq].text}”
          <span className="ml-2 not-italic text-[10px] text-slate-600">
            ball {withCommentary.over}.{withCommentary.ballInOver}
          </span>
          {commentary[withCommentary.seq].fallback === false && (
            <span
              title="Generated by the match AI and checked against live data"
              className="ml-1 rounded bg-accent/15 px-1 py-0.5 text-[9px] font-bold not-italic text-accent"
            >
              AI
            </span>
          )}
        </p>
      )}
    </section>
  );
}
