/* Phase 5 E2E smoke: prediction flow + live leaderboard over WS (through Vite proxy). */
const { WebSocket } = require("ws");

const BASE = "http://localhost:5173";
const now = () => Date.now();

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

async function api(path, opts = {}) {
  const res = await fetch(BASE + path, {
    method: opts.method ?? "GET",
    headers: {
      "Content-Type": "application/json",
      ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {}),
    },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, body: data };
}

(async () => {
  // 1. signup a fan
  const signup = await api("/api/auth/signup", {
    method: "POST",
    body: { email: `p5-${now()}@t.dev`, password: "Password1", name: "Phase5" },
  });
  assert(signup.status === 201 && signup.body.token, `signup failed: ${signup.status}`);
  const token = signup.body.token;
  console.log("signup OK: role =", signup.body.user.role);

  // 2. open WS so we can watch for the leaderboard broadcast
  const m = await api("/api/matches");
  const demo = m.body.matches.find((x) => x.id === "demo");
  assert(demo, "demo match missing");
  const openOver = demo.openOver;
  console.log("demo: seq =", demo.seq, "openOver =", openOver, "gameNo =", demo.gameNo);

  const wsMsgs = [];
  const ws = new WebSocket(`ws://localhost:5173/ws?matchId=demo&since=${demo.seq}`);
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("ws connect timeout")), 10000);
    ws.on("open", () => {
      clearTimeout(t);
      resolve();
    });
    ws.on("error", (e) => {
      clearTimeout(t);
      reject(e);
    });
  });
  ws.on("message", (raw) => wsMsgs.push(JSON.parse(raw.toString())));
  console.log("ws connected");

  // 3. place a prediction for the currently open over
  const bucket = ["0-5", "6-10", "11+"][openOver % 3];
  const pred = await api("/api/matches/demo/predictions", {
    method: "POST",
    token,
    body: { innings: 0, over: openOver, bucket },
  });
  assert(pred.status === 201, `predict failed: ${pred.status} ${JSON.stringify(pred.body)}`);
  console.log("prediction OK:", JSON.stringify(pred.body.prediction));

  // 4. duplicate -> 409
  const dup = await api("/api/matches/demo/predictions", {
    method: "POST",
    token,
    body: { innings: 0, over: openOver, bucket },
  });
  assert(dup.status === 409 && dup.body.error === "duplicate", `expected 409 duplicate, got ${dup.status}`);
  console.log("duplicate correctly rejected: 409", dup.body.error);

  // 5. leaderboard includes this fan
  const lb = await api("/api/matches/demo/leaderboard");
  assert(lb.status === 200, `leaderboard failed: ${lb.status}`);
  const entry = lb.body.leaderboard.find((e) => e.userId === signup.body.user.id);
  assert(entry, "fan missing from leaderboard");
  console.log("leaderboard OK:", JSON.stringify(entry), "gameNo =", lb.body.gameNo);

  // 6. wait for the WS leaderboard broadcast (pushed right after the POST)
  const deadline = now() + 5000;
  let lbMsg = null;
  while (now() < deadline && !lbMsg) {
    lbMsg = wsMsgs.find((x) => x.type === "leaderboard");
    if (!lbMsg) await new Promise((r) => setTimeout(r, 50));
  }
  assert(lbMsg, "no leaderboard WS broadcast received within 5s");
  assert(
    (lbMsg.entries || []).some((e) => e.userId === signup.body.user.id),
    "broadcast leaderboard missing the fan"
  );
  console.log("ws leaderboard broadcast OK:", lbMsg.entries.length, "entries");

  ws.close();
  console.log("PHASE5 SMOKE PASS");
  process.exit(0);
})().catch((e) => {
  console.error("PHASE5 SMOKE FAIL:", e.message);
  process.exit(1);
});
