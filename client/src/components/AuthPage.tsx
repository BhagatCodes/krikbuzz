import { FormEvent, KeyboardEvent, useState } from "react";
import { useAuth, ApiError } from "../auth";

export default function AuthPage() {
  const { login, signup } = useAuth();
  const [mode, setMode] = useState<"login" | "signup">("login");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [name, setName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  /** Roving tabindex: only the selected tab is in the tab order (M7). */
  const tabIndexFor = (m: "login" | "signup") => (mode === m ? 0 : -1);

  /** Arrow/Home/End move between tabs, matching the ARIA tabs pattern. */
  function onTabKeyDown(e: KeyboardEvent<HTMLDivElement>) {
    let next: "login" | "signup" | null = null;
    if (e.key === "ArrowRight" || e.key === "ArrowDown") next = mode === "login" ? "signup" : "login";
    else if (e.key === "ArrowLeft" || e.key === "ArrowUp") next = mode === "login" ? "signup" : "login";
    else if (e.key === "Home") next = "login";
    else if (e.key === "End") next = "signup";
    if (!next) return;
    e.preventDefault();
    setMode(next);
    setError(null);
    requestAnimationFrame(() => document.getElementById(next === "login" ? "tab-login" : "tab-signup")?.focus());
  }

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      if (mode === "login") await login(email.trim(), password);
      else await signup(email.trim(), password, name.trim());
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Network error - try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="mx-auto flex min-h-screen max-w-md flex-col justify-center px-4">
      <h1 className="text-center text-3xl font-black tracking-tight">
        Krikbuzz <span className="text-accent">Live</span>
      </h1>
      <p className="mt-1 text-center text-sm text-slate-400">Every ball, the moment it happens.</p>

      <form onSubmit={onSubmit} className="mt-8 rounded-xl bg-panel p-5 ring-1 ring-line" noValidate>
        <div
          role="tablist"
          aria-label="Sign in or sign up"
          onKeyDown={onTabKeyDown}
          className="flex gap-2"
        >
          <button
            type="button"
            id="tab-login"
            role="tab"
            aria-selected={mode === "login"}
            aria-controls="auth-panel"
            tabIndex={tabIndexFor("login")}
            onClick={() => {
              setMode("login");
              setError(null);
            }}
            className={`flex-1 rounded-md px-3 py-2 text-sm font-semibold focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent ${
              mode === "login" ? "bg-accent text-pitch" : "bg-pitch text-slate-400 hover:text-slate-200"
            }`}
          >
            Log in
          </button>
          <button
            type="button"
            id="tab-signup"
            role="tab"
            aria-selected={mode === "signup"}
            aria-controls="auth-panel"
            tabIndex={tabIndexFor("signup")}
            onClick={() => {
              setMode("signup");
              setError(null);
            }}
            className={`flex-1 rounded-md px-3 py-2 text-sm font-semibold focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent ${
              mode === "signup" ? "bg-accent text-pitch" : "bg-pitch text-slate-400 hover:text-slate-200"
            }`}
          >
            Sign up
          </button>
        </div>

        <div
          role="tabpanel"
          id="auth-panel"
          aria-labelledby={mode === "login" ? "tab-login" : "tab-signup"}
          className="mt-4 space-y-3"
        >
          {mode === "signup" && (
            <div>
              <label htmlFor="name" className="block text-xs font-medium text-slate-400">
                Name
              </label>
              <input
                id="name"
                name="name"
                type="text"
                autoComplete="name"
                required
                value={name}
                onChange={(e) => setName(e.target.value)}
                className="mt-1 w-full rounded-md bg-pitch px-3 py-2 text-sm text-slate-100 ring-1 ring-line focus:ring-2 focus:ring-accent"
              />
            </div>
          )}
          <div>
            <label htmlFor="email" className="block text-xs font-medium text-slate-400">
              Email
            </label>
            <input
              id="email"
              name="email"
              type="email"
              autoComplete="email"
              required
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              className="mt-1 w-full rounded-md bg-pitch px-3 py-2 text-sm text-slate-100 ring-1 ring-line focus:ring-2 focus:ring-accent"
            />
          </div>
          <div>
            <label htmlFor="password" className="block text-xs font-medium text-slate-400">
              Password {mode === "signup" && <span className="text-slate-600">(min 8 chars)</span>}
            </label>
            <input
              id="password"
              name="password"
              type="password"
              autoComplete={mode === "login" ? "current-password" : "new-password"}
              required
              minLength={mode === "signup" ? 8 : 1}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              className="mt-1 w-full rounded-md bg-pitch px-3 py-2 text-sm text-slate-100 ring-1 ring-line focus:ring-2 focus:ring-accent"
            />
          </div>
        </div>

        {error && (
          <p role="alert" className="mt-3 rounded-md bg-wicket/10 px-3 py-2 text-sm text-wicket">
            {error}
          </p>
        )}

        <button
          type="submit"
          disabled={busy}
          className="mt-4 w-full rounded-md bg-accent px-4 py-2.5 text-sm font-bold text-pitch transition hover:brightness-110 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent disabled:opacity-50"
        >
          {busy ? "Please wait…" : mode === "login" ? "Log in" : "Create account"}
        </button>

        <p className="mt-3 text-center text-xs text-slate-500">
          Demo admin: <code className="text-slate-400">admin@krikbuzz.test</code> (see README)
        </p>
      </form>
    </main>
  );
}
