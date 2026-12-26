import { FormEvent, useEffect, useRef, useState } from "react";
import { ChatMsg } from "../types";

interface Props {
  chat: ChatMsg[];
  status: string;
  sendChat(text: string): Promise<{ ok: true } | { ok: false; status: number; message: string }>;
}

const MAX_LEN = 500;

/**
 * Match chat (M5). New messages arrive over WS and are announced politely;
 * moderation (422) and the 5/10s rate limit (429) are surfaced inline.
 */
export default function ChatPanel({ chat, status, sendChat }: Props) {
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const [notice, setNotice] = useState<{ kind: "err" | "info"; text: string } | null>(null);
  const listRef = useRef<HTMLOListElement>(null);
  const bottomRef = useRef<HTMLDivElement>(null);

  // Keep the newest message in view.
  useEffect(() => {
    bottomRef.current?.scrollIntoView({ block: "nearest" });
  }, [chat.length]);

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    const body = text.trim();
    if (!body || body.length > MAX_LEN || sending) return;
    setSending(true);
    setNotice(null);
    try {
      const res = await sendChat(body);
      if (res.ok) {
        setText("");
      } else {
        setNotice({
          kind: "err",
          text:
            res.status === 429
              ? "Slow down - you can send 5 messages every 10 seconds."
              : res.status === 422
                ? res.message
                : res.status === 401
                  ? "Your session expired - log in again to chat."
                  : res.message,
        });
      }
    } finally {
      setSending(false);
    }
  }

  const remaining = MAX_LEN - text.length;

  return (
    <section aria-labelledby="chat-heading" className="flex flex-col rounded-xl bg-panel p-4 ring-1 ring-line">
      <div className="flex items-center justify-between gap-2">
        <h2 id="chat-heading" className="text-sm font-semibold uppercase tracking-wide text-slate-400">
          Fan chat
        </h2>
        <span className="text-[10px] text-slate-500">
          {status === "live" ? "live" : status === "reconnecting" ? "reconnecting…" : "connecting…"}
        </span>
      </div>

      {chat.length === 0 ? (
        <p className="mt-3 rounded-lg bg-pitch px-3 py-4 text-center text-sm text-slate-500">
          No messages yet - say hello to the other fans.
        </p>
      ) : (
        <ol
          ref={listRef}
          aria-label="Chat messages"
          tabIndex={0}
          className="mt-3 max-h-56 space-y-2 overflow-y-auto pr-1 focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent"
        >
          {chat.map((m) => (
            <li key={m.id} className="text-sm">
              <span className="font-semibold text-accent">{m.name}</span>{" "}
              <span className="text-[10px] text-slate-600">
                {new Date(m.ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
              </span>
              <p className="break-words text-slate-300">{m.text}</p>
            </li>
          ))}
          <div ref={bottomRef} aria-hidden="true" />
        </ol>
      )}

      {/* Announce new messages to screen readers without stealing focus. */}
      <p role="log" aria-live="polite" className="sr-only">
        {chat.length > 0 ? `Latest from ${chat[chat.length - 1].name}: ${chat[chat.length - 1].text}` : ""}
      </p>

      <form onSubmit={onSubmit} className="mt-3">
        <label htmlFor="chat-input" className="sr-only">
          Message
        </label>
        <div className="flex gap-2">
          <input
            id="chat-input"
            type="text"
            value={text}
            maxLength={MAX_LEN}
            onChange={(e) => setText(e.target.value)}
            placeholder="Cheer your team…"
            className="min-w-0 flex-1 rounded-md bg-pitch px-3 py-2 text-sm text-slate-100 ring-1 ring-line placeholder:text-slate-600 focus:ring-2 focus:ring-accent"
          />
          <button
            type="submit"
            disabled={sending || text.trim().length === 0}
            className="rounded-md bg-accent px-3 py-2 text-sm font-bold text-pitch hover:bg-accent/85 focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent disabled:cursor-not-allowed disabled:opacity-50"
          >
            {sending ? "…" : "Send"}
          </button>
        </div>
        <div className="mt-1 flex items-center justify-between gap-2 text-[10px]">
          <p role="status" aria-live="polite" className={notice?.kind === "err" ? "text-wicket" : "text-slate-500"}>
            {notice?.text ?? ""}
          </p>
          <span className={remaining < 50 ? "text-amber-400" : "text-slate-600"} aria-hidden="true">
            {remaining}
          </span>
        </div>
      </form>
    </section>
  );
}
