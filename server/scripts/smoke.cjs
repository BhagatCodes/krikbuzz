/* Quick E2E smoke through the Vite proxy: HTML, API proxy, WS proxy + live ball. */
const { WebSocket } = require("ws");

const BASE = "http://localhost:5173";

async function retry(fn, tries = 40, delayMs = 500) {
  let lastErr;
  for (let i = 0; i < tries; i++) {
    try {
      return await fn();
    } catch (e) {
      lastErr = e;
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }
  throw lastErr;
}

(async () => {
  // 1. HTML served by Vite
  const html = await retry(async () => {
    const r = await fetch(BASE + "/");
    if (!r.ok) throw new Error("vite not up: " + r.status);
    return r.text();
  });
  console.log("html:", html.includes("<div id=\"root\">") ? "OK (root div)" : "MISSING ROOT");

  // 2. API proxied through Vite
  const health = await fetch(BASE + "/api/health").then((r) => r.json());
  console.log("health via proxy:", JSON.stringify(health));

  // 3. signup via proxy
  const signup = await fetch(BASE + "/api/auth/signup", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: `e2e${Date.now()}@t.dev`, password: "Password1", name: "E2E" }),
  }).then((r) => r.json());
  console.log("signup via proxy: role =", signup.user?.role, "token?", Boolean(signup.token));

  // 4. WS through the Vite proxy with since=0 -> replay + ready, then a live ball
  const m = await fetch(BASE + "/api/matches").then((r) => r.json());
  const demo = m.matches.find((x) => x.id === "demo");
  console.log("demo before ws: seq =", demo.seq, "score =", demo.score.runs + "/" + demo.score.wickets);

  await new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://localhost:5173/ws?matchId=demo&since=0`);
    const seqs = [];
    const t = setTimeout(() => {
      ws.close();
      reject(new Error("timed out waiting for replay+ready; seqs=" + JSON.stringify(seqs)));
    }, 15000);
    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.type === "ball") seqs.push(msg.seq);
      if (msg.type === "ready") {
        console.log("ws ready: lastSeq =", msg.lastSeq, "| replayed", seqs.length, "balls | first =", seqs[0], "last =", seqs[seqs.length - 1]);
        // wait for one live ball
        const before = seqs.length;
        const liveTimer = setInterval(() => {
          if (seqs.length > before) {
            clearInterval(liveTimer);
            clearTimeout(t);
            console.log("live ball received: seq =", seqs[seqs.length - 1], "(replay was", before, "balls)");
            ws.close();
            resolve();
          }
        }, 100);
      }
    });
    ws.on("error", (e) => {
      clearTimeout(t);
      reject(e);
    });
  });

  console.log("SMOKE PASS");
  process.exit(0);
})().catch((e) => {
  console.error("SMOKE FAIL:", e.message);
  process.exit(1);
});
