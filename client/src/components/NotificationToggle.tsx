import { useCallback, useEffect, useState } from "react";
import { api, ApiError } from "../api";

/**
 * Web Push opt-in (bonus).
 *
 * The initial state is optimistic ("off"): on a first load the service worker
 * may not be registered yet, so an "unavailable" flash would be wrong. If the
 * worker really is missing, enabling fails with a clear message instead.
 *
 * In dev the worker is deliberately not installed (a cached shell would fight
 * Vite's module rewriting), so the same message appears there.
 *
 * Unsubscribing is idempotent and always clears the local subscription, even
 * if the server call fails, so the button can never get stuck "on".
 */

type State = "checking" | "on" | "off" | "unavailable";

const browserSupported =
  typeof window !== "undefined" &&
  "Notification" in window &&
  "serviceWorker" in navigator &&
  "PushManager" in window;

/** VAPID keys are base64url; PushManager wants raw bytes. */
function urlBase64ToUint8Array(base64: string): Uint8Array {
  const padding = "=".repeat((4 - (base64.length % 4)) % 4);
  const normalized = (base64 + padding).replace(/-/g, "+").replace(/_/g, "/");
  const raw = atob(normalized);
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  return bytes;
}

async function currentSubscription(): Promise<PushSubscription | null> {
  const reg = await navigator.serviceWorker.getRegistration();
  return reg ? reg.pushManager.getSubscription() : null;
}

interface Props {
  matchId: string;
}

export default function NotificationToggle({ matchId }: Props) {
  const [state, setState] = useState<State>(browserSupported ? "checking" : "unavailable");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const refresh = useCallback(async () => {
    if (!browserSupported) return;
    try {
      const sub = await currentSubscription();
      setState(sub ? "on" : "off");
    } catch {
      setState("unavailable");
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  async function enable() {
    setBusy(true);
    setError(null);
    try {
      const permission = await Notification.requestPermission();
      if (permission !== "granted") {
        setError("Notifications are blocked - allow them in your browser settings.");
        return;
      }

      const reg = await navigator.serviceWorker.getRegistration();
      if (!reg) {
        setError("The offline app shell is not installed yet - reload and try again.");
        return;
      }

      // 503 push_unconfigured comes back as an ApiError with a readable message.
      const { publicKey } = await api<{ publicKey: string }>(
        `/matches/${matchId}/push/public-key`
      );

      const sub = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(publicKey) as BufferSource,
      });

      const json = sub.toJSON() as { keys?: { p256dh?: string; auth?: string } };
      await api(`/matches/${matchId}/push/subscribe`, {
        method: "POST",
        body: {
          endpoint: sub.endpoint,
          keys: { p256dh: json.keys?.p256dh ?? "", auth: json.keys?.auth ?? "" },
        },
      });

      setState("on");
    } catch (e) {
      if (e instanceof ApiError && e.status === 503) {
        setError("Notifications aren't switched on for this server yet.");
      } else if (e instanceof ApiError && e.status === 401) {
        setError("Sign in again to turn on notifications.");
      } else {
        setError("Couldn't turn on notifications - please try again.");
      }
      // A half-made local subscription would wedge the button; roll it back.
      await currentSubscription()?.then((s) => s?.unsubscribe().catch(() => undefined));
    } finally {
      setBusy(false);
    }
  }

  async function disable() {
    setBusy(true);
    setError(null);
    try {
      const sub = await currentSubscription();
      if (sub) {
        try {
          await api(`/matches/${matchId}/push/unsubscribe`, {
            method: "POST",
            body: { endpoint: sub.endpoint },
          });
        } catch {
          /* offline is fine: still drop the local subscription */
        }
        await sub.unsubscribe().catch(() => undefined);
      }
      setState("off");
    } catch {
      setError("Couldn't turn off notifications.");
    } finally {
      setBusy(false);
    }
  }

  if (state === "checking") {
    return <span className="text-[10px] text-slate-600">Checking notifications…</span>;
  }

  if (state === "unavailable") {
    return (
      <button
        type="button"
        disabled
        title={
          browserSupported
            ? "Notifications need the installed app (production build)"
            : "This browser does not support notifications"
        }
        className="rounded-md bg-pitch px-2.5 py-1 text-[11px] font-semibold text-slate-500 ring-1 ring-line disabled:cursor-not-allowed disabled:opacity-50"
      >
        Notify me
      </button>
    );
  }

  const on = state === "on";

  return (
    <div className="flex items-center gap-2">
      <button
        type="button"
        aria-label="Match alerts"
        aria-pressed={on}
        disabled={busy}
        onClick={() => (on ? void disable() : void enable())}
        title={
          on
            ? "Stop getting wicket and over alerts for this match"
            : "Get an alert on a wicket or a completed over"
        }
        className={`rounded-md px-2.5 py-1 text-[11px] font-semibold ring-1 transition focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent disabled:cursor-not-allowed disabled:opacity-50 ${
          on
            ? "bg-six/15 text-six ring-six"
            : "bg-pitch text-slate-400 ring-line hover:text-accent hover:ring-accent"
        }`}
      >
        {busy ? "…" : on ? "Alerts on" : "Notify me"}
      </button>
      <span role="status" aria-live="polite" className="sr-only">
        {error ?? (on ? "Match alerts enabled" : "")}
      </span>
      {error && (
        <span className="max-w-[16rem] text-[10px] leading-tight text-wicket">{error}</span>
      )}
    </div>
  );
}
