/**
 * Krikbuzz Live service worker - offline SHELL only.
 *
 * Live match data is deliberately never cached: a stale score is worse than no
 * score, and the WebSocket reconnect logic in useLiveMatch.ts is the single
 * source of truth for freshness. When the network is gone the app still opens
 * (cached shell) and shows its own "reconnecting" state.
 */
const CACHE = "krikbuzz-shell-v1";
const SHELL = [
  "/",
  "/index.html",
  "/manifest.webmanifest",
  "/icon-192.png",
  "/icon-512.png",
  "/maskable-512.png",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE);
      await cache.addAll(SHELL);
      // Vite fingerprints the JS/CSS, so their names are unknown at write
      // time. Pull them out of the shell HTML and cache them too - otherwise
      // the first offline launch would render an empty page.
      const cached = await cache.match("/index.html");
      if (cached) {
        const html = await cached.text();
        const assets = [...html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)].map((m) => m[1]);
        await Promise.all(
          assets.map((url) =>
            fetch(url)
              .then((res) => (res.ok ? cache.put(url, res.clone()) : undefined))
              .catch(() => undefined)
          )
        );
        // Drop bundles from a previous deploy so the cache does not grow
        // forever. (Nothing can be served from them: the HTML now points at
        // the new hashed names.)
        const wanted = new Set(assets);
        const stale = (await cache.keys()).filter((req) => {
          const path = new URL(req.url).pathname;
          return path.startsWith("/assets/") && !wanted.has(path);
        });
        await Promise.all(stale.map((req) => cache.delete(req)));
      }
      await self.skipWaiting();
    })()
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)));
      await self.clients.claim();
    })()
  );
});

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;

  const url = new URL(request.url);
  // Cross-origin (Groq, push services) and the API/WS surface: never cached.
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith("/api/") || url.pathname.startsWith("/ws")) return;

  // Navigations: network first, fall back to the cached shell when offline.
  if (request.mode === "navigate") {
    event.respondWith(
      fetch(request)
        .then((res) => {
          if (res.ok) {
            const copy = res.clone();
            caches.open(CACHE).then((c) => c.put("/index.html", copy));
          }
          return res;
        })
        .catch(async () => (await caches.match("/index.html")) ?? Response.error())
    );
    return;
  }

  // Static assets (hashed by Vite): cache first, then network.
  event.respondWith(
    (async () => {
      const hit = await caches.match(request);
      if (hit) return hit;
      const res = await fetch(request);
      if (res.ok) {
        const copy = res.clone();
        caches.open(CACHE).then((c) => c.put(request, copy));
      }
      return res;
    })()
  );
});
