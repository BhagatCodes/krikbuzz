import { Request, Response, NextFunction } from "express";
import { ZodError } from "zod";

export class HttpError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string
  ) {
    super(message);
  }
}

export function notFoundHandler(req: Request, res: Response): void {
  // Browsers that ask for a page (text/html) on a non-API path get a real 404
  // page; API paths and API clients always get the JSON error envelope, which
  // the published contract promises.
  const wantsHtml =
    req.method === "GET" &&
    !req.path.startsWith("/api") &&
    (req.headers.accept ?? "").includes("text/html");
  if (wantsHtml) {
    res
      .status(404)
      // The page is static text: no scripts, no subresources, inline CSS only.
      .set("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'")
      .type("html")
      .send(notFoundPage(req.method, req.path));
    return;
  }
  res.status(404).json({ error: "not_found", message: `No route ${req.method} ${req.path}` });
}

/** Escape untrusted text (the requested path) for HTML interpolation. */
function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) =>
    c === "&" ? "&amp;" : c === "<" ? "&lt;" : c === ">" ? "&gt;" : c === '"' ? "&quot;" : "&#39;"
  );
}

/** Self-contained 404 page (no assets, no JS) for the API origin. */
function notFoundPage(method: string, rawPath: string): string {
  // Show a readable path: decode %3Cscript%3E to <script> for the human, then
  // escape it on the way out (decode first, escape second - never the reverse).
  let path = rawPath;
  try {
    path = decodeURIComponent(rawPath);
  } catch {
    /* malformed escapes: show as-is */
  }
  const shown = path.length > 200 ? `${path.slice(0, 200)}…` : path;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>404 - Krikbuzz Live</title>
<style>
  body { margin:0; min-height:100vh; display:flex; align-items:center; justify-content:center;
         background:#0b1220; color:#e2e8f0; font-family:ui-sans-serif,system-ui,-apple-system,sans-serif; }
  main { max-width:32rem; padding:1.5rem; text-align:center; }
  .code { margin:0; font-size:4.5rem; font-weight:900; letter-spacing:-0.04em; color:#f87171; }
  h1 { margin:.75rem 0 0; font-size:1.25rem; font-weight:800; }
  p { margin:.5rem 0 0; font-size:.875rem; color:#94a3b8; line-height:1.5; }
  code { display:inline-block; max-width:100%; margin-top:1rem; padding:.375rem .75rem; overflow-wrap:anywhere;
         background:#121a2b; border:1px solid #1f2b45; border-radius:.375rem;
         font-family:ui-monospace,SFMono-Regular,Menlo,monospace; font-size:.75rem; color:#64748b; }
</style>
</head>
<body>
<main>
<p class="code" aria-hidden="true">404</p>
<h1>That delivery went wide</h1>
<p>No route for <strong>${escapeHtml(method)} ${escapeHtml(shown)}</strong>. The Krikbuzz Live API lives under <code>/api</code> &mdash; the match centre is a separate client app.</p>
<code>${escapeHtml(method)} ${escapeHtml(shown)}</code>
</main>
</body>
</html>`;
}

// eslint-disable-next-line @typescript-eslint/no-unused-vars
export function errorHandler(err: unknown, _req: Request, res: Response, _next: NextFunction): void {
  if (err instanceof ZodError) {
    res.status(400).json({
      error: "validation",
      message: "Invalid request body",
      details: err.errors.map((e) => ({ path: e.path.join("."), message: e.message })),
    });
    return;
  }
  if (err instanceof HttpError) {
    res.status(err.status).json({ error: err.code, message: err.message });
    return;
  }
  if (err instanceof SyntaxError && "body" in err) {
    res.status(400).json({ error: "validation", message: "Malformed JSON body" });
    return;
  }
  console.error("[error]", err);
  res.status(500).json({ error: "internal", message: "Internal server error" });
}
