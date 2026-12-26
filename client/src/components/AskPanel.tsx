import { FormEvent, useEffect, useRef, useState } from "react";
import { dictationSupported, startDictation, DictationHandle } from "../speech";

interface Props {
  ask(question: string): Promise<{ ok: true; answer: string } | { ok: false; status: number; message: string }>;
}

const SUGGESTIONS = [
  "What's the score?",
  "Who is the top scorer?",
  "Show the leaderboard",
  "How many runs in the last over?",
];

const canDictate = dictationSupported();

/**
 * Ask the match assistant (M6). The server only uses the LLM to pick an
 * intent - every number in the reply is computed from the database, so the
 * answer is always real. Rate limited to 10 questions a minute.
 *
 * Optional voice input fills the question field from a single utterance; it
 * deliberately does NOT auto-submit, so a misheard question never spends one
 * of the fan's ten asks per minute.
 */
export default function AskPanel({ ask }: Props) {
  const [question, setQuestion] = useState("");
  const [answer, setAnswer] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [listening, setListening] = useState(false);
  const dictationRef = useRef<DictationHandle | null>(null);

  // Never leave a microphone open if the panel unmounts mid-listen.
  useEffect(() => () => dictationRef.current?.stop(), []);

  function toggleDictation() {
    if (listening) {
      dictationRef.current?.stop();
      return;
    }
    setError(null);
    const handle = startDictation({
      onResult: (text) => setQuestion(text),
      onEnd: () => {
        setListening(false);
        dictationRef.current = null;
      },
      onError: (message) => {
        if (message) setError(message);
      },
    });
    if (!handle) return;
    dictationRef.current = handle;
    setListening(true);
  }

  async function submit(q: string) {
    const body = q.trim();
    if (!body || busy) return;
    setBusy(true);
    setError(null);
    setAnswer(null);
    try {
      const res = await ask(body);
      if (res.ok) setAnswer(res.answer);
      else {
        setError(
          res.status === 429
            ? "That's 10 questions in a minute - try again shortly."
            : res.status === 404
              ? "Match not found."
              : res.message
        );
      }
    } finally {
      setBusy(false);
    }
  }

  function onSubmit(e: FormEvent) {
    e.preventDefault();
    void submit(question);
  }

  return (
    <section aria-labelledby="ask-heading" className="flex flex-col rounded-xl bg-panel p-4 ring-1 ring-line">
      <div className="flex items-center justify-between gap-2">
        <h2 id="ask-heading" className="text-sm font-semibold uppercase tracking-wide text-slate-400">
          Ask Krikbuzz
        </h2>
        <span className="text-[10px] text-slate-500">answers from live data</span>
      </div>

      <form onSubmit={onSubmit} className="mt-3">
        <label htmlFor="ask-input" className="sr-only">
          Ask a question about the match
        </label>
        <div className="flex gap-2">
          <input
            id="ask-input"
            type="text"
            value={question}
            maxLength={400}
            onChange={(e) => setQuestion(e.target.value)}
            placeholder="Who is the top scorer?"
            className="min-w-0 flex-1 rounded-md bg-pitch px-3 py-2 text-sm text-slate-100 ring-1 ring-line placeholder:text-slate-600 focus:ring-2 focus:ring-accent"
          />
          <button
            type="button"
            onClick={toggleDictation}
            aria-pressed={listening}
            aria-label={listening ? "Stop voice input" : "Ask by voice"}
            disabled={!canDictate}
            title={
              !canDictate
                ? "Voice input is not supported in this browser"
                : listening
                  ? "Stop listening"
                  : "Speak your question"
            }
            className={`shrink-0 rounded-md px-3 py-2 text-sm font-bold ring-1 transition focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent disabled:cursor-not-allowed disabled:opacity-40 ${
              listening
                ? "bg-wicket/15 text-wicket ring-wicket"
                : "bg-pitch text-slate-300 ring-line hover:text-accent hover:ring-accent"
            }`}
          >
            {listening ? "Stop" : "Mic"}
          </button>
          <button
            type="submit"
            disabled={busy || question.trim().length === 0}
            className="rounded-md bg-accent px-3 py-2 text-sm font-bold text-pitch hover:bg-accent/85 focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent disabled:cursor-not-allowed disabled:opacity-50"
          >
            {busy ? "…" : "Ask"}
          </button>
        </div>
      </form>

      <p aria-live="polite" className="mt-1.5 text-[10px] text-slate-600">
        {listening ? "Listening - speak your question, then press Stop." : ""}
      </p>

      <div className="mt-2 flex flex-wrap gap-1.5">
        {SUGGESTIONS.map((s) => (
          <button
            key={s}
            type="button"
            onClick={() => {
              setQuestion(s);
              void submit(s);
            }}
            disabled={busy}
            className="rounded-full bg-pitch px-2 py-1 text-[10px] text-slate-400 ring-1 ring-line hover:text-accent hover:ring-accent focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent disabled:opacity-50"
          >
            {s}
          </button>
        ))}
      </div>

      {/* aria-live: the answer is announced when it arrives */}
      <div role="status" aria-live="polite" className="mt-3 min-h-12">
        {busy && <p className="text-sm text-slate-500">Thinking…</p>}
        {error && <p className="text-sm text-wicket">{error}</p>}
        {answer && (
          <p className="rounded-md bg-pitch px-3 py-2 text-sm leading-relaxed text-slate-300 ring-1 ring-line">
            {answer}
          </p>
        )}
        {!busy && !error && !answer && (
          <p className="text-xs text-slate-600">Ask about the score, top scorers, the leaderboard or your predictions.</p>
        )}
      </div>
    </section>
  );
}
