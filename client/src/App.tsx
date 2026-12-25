import { useEffect, useState } from "react";

type Health = { status: string } | null;

/** Phase 1 placeholder: the full match centre UI lands in phase 4. */
export default function App() {
  const [health, setHealth] = useState<Health>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    fetch("/api/health")
      .then((r) => r.json())
      .then((d: Health) => alive && setHealth(d))
      .catch((e: Error) => alive && setError(e.message));
    return () => {
      alive = false;
    };
  }, []);

  return (
    <main className="mx-auto max-w-3xl p-6">
      <h1 className="text-2xl font-bold">Krikbuzz Live</h1>
      <p className="mt-2 text-slate-400" role="status" aria-live="polite">
        API health: {error ? `error - ${error}` : health ? health.status : "loading..."}
      </p>
    </main>
  );
}
