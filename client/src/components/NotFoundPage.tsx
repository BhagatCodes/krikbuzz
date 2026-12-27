import { useEffect } from "react";

/**
 * 404 page for any URL that is not the match centre (M7 error state).
 *
 * The app has exactly one route - the live match at "/" - and no router: the
 * path is read straight from the URL. Vite serves index.html for unknown
 * paths (SPA fallback), so React boots on a wrong URL and must decide what to
 * show. Rendering the match centre there would be a lie; this page is the
 * truth, with a way back.
 */

/** The only paths that render the app. */
const KNOWN_PATHS = new Set(["/", "/index.html"]);

/** Trailing slashes are not a different page ("/" and "//" are the app). */
export function isKnownPath(pathname: string): boolean {
  const p = pathname.replace(/\/+$/, "") || "/";
  return KNOWN_PATHS.has(p);
}

/** Long typed-in URLs must not blow out the layout (React escapes anyway). */
function displayPath(path: string): string {
  return path.length > 120 ? `${path.slice(0, 120)}…` : path;
}

export default function NotFoundPage({ path }: { path: string }) {
  useEffect(() => {
    document.title = "404 - Krikbuzz Live";
    return () => {
      document.title = "Krikbuzz Live";
    };
  }, []);

  return (
    <main className="mx-auto flex min-h-screen max-w-md flex-col items-center justify-center px-4 text-center">
      <p className="text-7xl font-black tracking-tight text-wicket" aria-hidden="true">
        404
      </p>
      <h1 className="mt-3 text-xl font-black tracking-tight">That delivery went wide</h1>
      <p className="mt-2 text-sm text-slate-400">
        There is no page at this address. The live match is one click away.
      </p>
      <p className="mt-4 max-w-full break-all rounded-md bg-panel px-3 py-1.5 font-mono text-xs text-slate-500 ring-1 ring-line">
        {displayPath(path)}
      </p>
      <a
        href="/"
        className="mt-6 rounded-md bg-accent px-4 py-2.5 text-sm font-bold text-pitch transition hover:brightness-110 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
      >
        Back to the live match
      </a>
    </main>
  );
}
