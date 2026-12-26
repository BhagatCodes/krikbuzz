/**
 * Speech synthesis helpers for the ball feed (bonus: voice read-out).
 *
 * Chrome drops an utterance queued in the same tick as `cancel()`, so the new
 * utterance is scheduled a moment later; `token` makes sure a superseded call
 * never fires and two balls never speak over each other.
 */

let token = 0;

export function speechSupported(): boolean {
  return (
    typeof window !== "undefined" &&
    "speechSynthesis" in window &&
    typeof window.SpeechSynthesisUtterance !== "undefined"
  );
}

/** Stop anything currently being read. */
export function cancelSpeech(): void {
  token += 1;
  if (speechSupported()) window.speechSynthesis.cancel();
}

/* ------------------------------------------------------------------ */
/* Dictation (bonus: voice input for the Ask panel)                     */
/* ------------------------------------------------------------------ */

/**
 * `SpeechRecognition` is still unprefixed-and-non-standard in the DOM lib, so
 * it is described structurally here instead of relying on ambient types.
 */
interface RecognitionEventLike {
  results?: ArrayLike<{ 0?: { transcript?: unknown } }>;
}
interface RecognitionErrorEventLike {
  error?: unknown;
}
interface RecognitionLike {
  lang: string;
  interimResults: boolean;
  maxAlternatives: number;
  continuous: boolean;
  onresult: ((event: RecognitionEventLike) => void) | null;
  onerror: ((event: RecognitionErrorEventLike) => void) | null;
  onend: (() => void) | null;
  start(): void;
  abort(): void;
}
type RecognitionCtor = new () => RecognitionLike;

export interface DictationHandle {
  /** Abandon the current listen without waiting for the browser to end it. */
  stop(): void;
}

function recognitionCtor(): RecognitionCtor | null {
  if (typeof window === "undefined") return null;
  const w = window as unknown as Record<string, unknown>;
  return (w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null) as RecognitionCtor | null;
}

export function dictationSupported(): boolean {
  return recognitionCtor() !== null;
}

function friendlyDictationError(code: string): string {
  switch (code) {
    case "not-allowed":
    case "service-not-allowed":
      return "Microphone access was denied - allow it in your browser to use voice input.";
    case "no-speech":
      return "I didn't catch that - try speaking again.";
    case "audio-capture":
      return "No microphone was found.";
    case "aborted":
      return ""; // user-initiated stop: not an error
    default:
      return "Voice input failed - type your question instead.";
  }
}

/**
 * Start listening once. The result is delivered as a finished transcript (the
 * question is filled in, never auto-submitted - a misheard question should
 * not spend one of the fan's ten-per-minute asks).
 *
 * Returns null when the browser has no speech recognition at all.
 */
export function startDictation(opts: {
  onResult(text: string): void;
  onEnd(): void;
  onError(message: string): void;
}): DictationHandle | null {
  const Ctor = recognitionCtor();
  if (!Ctor) return null;

  const rec = new Ctor();
  rec.lang = "en-GB";
  rec.interimResults = false;
  rec.maxAlternatives = 1;
  rec.continuous = false;

  let settled = false;
  const settle = (after?: () => void) => {
    if (settled) return;
    settled = true;
    after?.();
  };

  rec.onresult = (event) => {
    const transcript = event.results?.[0]?.[0]?.transcript;
    if (typeof transcript === "string" && transcript.trim()) {
      opts.onResult(transcript.trim());
    }
  };
  rec.onerror = (event) => {
    const code = typeof event.error === "string" ? event.error : "unknown";
    settle(() => {
      const message = friendlyDictationError(code);
      if (message) opts.onError(message);
      opts.onEnd();
    });
  };
  rec.onend = () => settle(() => opts.onEnd());

  try {
    rec.start();
  } catch {
    settle(() => {
      opts.onError("Voice input could not start.");
      opts.onEnd();
    });
    return null;
  }

  return {
    stop: () => {
      try {
        rec.abort();
      } catch {
        /* already finished */
      }
      settle(() => opts.onEnd());
    },
  };
}

/**
 * Read `text` aloud, replacing whatever was playing. Silently does nothing
 * when speech is unavailable (headless browsers, older Safari).
 */
export function speak(text: string, opts: { rate?: number } = {}): void {
  if (!speechSupported()) return;
  const trimmed = text.trim();
  if (!trimmed) return;

  const synth = window.speechSynthesis;
  const mine = ++token;
  synth.cancel();

  const utterance = new SpeechSynthesisUtterance(trimmed);
  utterance.rate = opts.rate ?? 1.05;
  utterance.lang = "en-GB";

  window.setTimeout(() => {
    if (mine !== token) return; // a newer call took over
    synth.speak(utterance);
  }, 60);
}
