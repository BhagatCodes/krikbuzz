import { useCallback, useEffect, useState } from "react";
import { api, ApiError } from "../api";
import { Bucket, MatchState } from "../types";

const BUCKETS: { value: Bucket; label: string; hint: string }[] = [
  { value: "0-5", label: "0-5", hint: "Quiet over" },
  { value: "6-10", label: "6-10", hint: "Solid over" },
  { value: "11+", label: "11+", hint: "Big over" },
];

interface MineResponse {
  predictions: { over: number; bucket: Bucket; points: number; scored: boolean }[];
  openOver: number;
}

interface Props {
  match: MatchState;
  /** Called after a successful prediction so other panels can refresh. */
  onPredicted?(): void;
}

/**
 * Place one bucket prediction per over, locked the moment the first delivery
 * of that over is bowled (M4). Shows the caller's own predictions and points.
 */
export default function PredictionsPanel({ match, onPredicted }: Props) {
  const [mine, setMine] = useState<MineResponse["predictions"]>([]);
  const [bucket, setBucket] = useState<Bucket>("6-10");
  const [submitting, setSubmitting] = useState(false);
  const [message, setMessage] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  const [loadingMine, setLoadingMine] = useState(true);

  const matchId = match.id;
  const openOver = match.openOver;
  const locked = openOver >= match.maxOvers;

  const loadMine = useCallback(async () => {
    try {
      const r = await api<MineResponse>(`/matches/${matchId}/predictions`);
      setMine(r.predictions);
      setMessage(null);
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) {
        setMessage({ kind: "err", text: "Your session expired - log in again to predict." });
      }
      // transient errors keep the last known list on screen
    } finally {
      setLoadingMine(false);
    }
  }, [matchId]);

  useEffect(() => {
    void loadMine();
  }, [loadMine]);

  // A new over opens (server advances openOver) - clear stale confirmation.
  useEffect(() => {
    setMessage(null);
  }, [openOver]);

  const alreadyPredicted = mine.some((p) => p.over === openOver && !locked);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (locked || alreadyPredicted || submitting) return;
    setSubmitting(true);
    try {
      await api(`/matches/${matchId}/predictions`, {
        method: "POST",
        body: { innings: 0, over: openOver, bucket },
      });
      setMessage({ kind: "ok", text: `Predicted over ${openOver + 1}: ${bucket} runs. Good luck!` });
      await loadMine();
      onPredicted?.();
    } catch (err) {
      if (err instanceof ApiError) {
        if (err.status === 409 && err.code === "locked") {
          setMessage({ kind: "err", text: "That over just started - predictions are locked now." });
          void loadMine();
        } else if (err.status === 409 && err.code === "duplicate") {
          setMessage({ kind: "err", text: "You already predicted this over." });
          void loadMine();
        } else if (err.status === 401) {
          setMessage({ kind: "err", text: "Your session expired - log in again to predict." });
        } else {
          setMessage({ kind: "err", text: err.message });
        }
      } else {
        setMessage({ kind: "err", text: "Could not reach the server - try again." });
      }
    } finally {
      setSubmitting(false);
    }
  }

  const totalPoints = mine.reduce((sum, p) => sum + p.points, 0);

  return (
    <section aria-labelledby="predictions-heading" className="rounded-xl bg-panel p-4 ring-1 ring-line">
      <div className="flex items-center justify-between gap-2">
        <h2 id="predictions-heading" className="text-sm font-semibold uppercase tracking-wide text-slate-400">
          Predictions
        </h2>
        <span className="text-xs text-slate-500">
          My points: <span className="font-bold text-accent tabular-nums">{totalPoints}</span>
        </span>
      </div>

      {locked ? (
        <p className="mt-3 rounded-md bg-pitch px-3 py-2 text-sm text-slate-400">
          Innings complete - no over is open for predictions.
        </p>
      ) : (
        <form onSubmit={submit} className="mt-3">
          <fieldset disabled={submitting || alreadyPredicted}>
            <legend className="text-sm text-slate-300">
              How many runs in over <span className="font-bold text-accent">{openOver + 1}</span>?
            </legend>
            <div className="mt-2 grid grid-cols-3 gap-2">
              {BUCKETS.map((b) => (
                <label
                  key={b.value}
                  className={`cursor-pointer rounded-lg px-2 py-2 text-center ring-1 transition peer-focus-visible:outline peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-accent ${
                    bucket === b.value
                      ? "bg-accent/15 text-accent ring-accent"
                      : "bg-pitch text-slate-300 ring-line hover:ring-slate-500"
                  } ${submitting || alreadyPredicted ? "cursor-not-allowed opacity-60" : ""}`}
                >
                  <input
                    type="radio"
                    name="bucket"
                    value={b.value}
                    checked={bucket === b.value}
                    onChange={() => setBucket(b.value)}
                    className="peer sr-only"
                  />
                  <span className="block text-sm font-bold tabular-nums">{b.label}</span>
                  <span className="block text-[10px] text-slate-500">{b.hint}</span>
                </label>
              ))}
            </div>
          </fieldset>

          <button
            type="submit"
            disabled={submitting || alreadyPredicted}
            className="mt-3 w-full rounded-md bg-accent px-3 py-2 text-sm font-bold text-pitch hover:bg-accent/85 focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent disabled:cursor-not-allowed disabled:opacity-50"
          >
            {submitting ? "Submitting…" : alreadyPredicted ? "Prediction locked in" : "Lock in prediction"}
          </button>
        </form>
      )}

      <p role="status" aria-live="polite" className="mt-2 min-h-5 text-sm">
        {message && (
          <span className={message.kind === "ok" ? "text-green-400" : "text-wicket"}>{message.text}</span>
        )}
      </p>

      <div className="mt-3 border-t border-line pt-3">
        <h3 className="text-xs font-semibold uppercase tracking-wide text-slate-500">My predictions</h3>
        {loadingMine ? (
          <p role="status" className="mt-2 text-sm text-slate-500">
            Loading your predictions…
          </p>
        ) : mine.length === 0 ? (
          <p className="mt-2 text-sm text-slate-500">No predictions yet - pick a bucket above.</p>
        ) : (
          <ul className="mt-2 space-y-1 text-sm">
            {mine.map((p) => (
              <li key={p.over} className="flex items-center justify-between gap-2">
                <span className="text-slate-400">
                  Over {p.over + 1}: <span className="font-semibold text-slate-200">{p.bucket}</span>
                </span>
                <span
                  className={`tabular-nums ${
                    p.scored ? (p.points > 0 ? "font-semibold text-green-400" : "text-slate-500") : "text-amber-400"
                  }`}
                >
                  {p.scored ? `${p.points} pts` : "pending"}
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}
