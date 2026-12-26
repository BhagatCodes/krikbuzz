/* Phase 6 E2E smoke: chat send -> WS fan-out, moderation 422, 5/10s 429 (Vite proxy). */
const { WebSocket } = require("ws");

const BASE = "http://localhost:5173";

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
  return { status: res.status, body: await res.json().catch(() => ({})), headers: res.headers };
}

(async () => {
  // 1. signup a fan
  const signup = await api("/api/auth/signup", {
    method: "POST",
    body: { email: `p6-${Date.now()}@t.dev`, password: "Password1", name: "Chat Fan" },
  });
  assert(signup.status === 201, `signup failed: ${signup.status}`);
  const token = signup.body.token;
  console.log("signup OK");

  // 2. connect WS so we can watch the fan-out
  const wsMsgs = [];
  const ws = new WebSocket("ws://localhost:5173/ws?matchId=demo&since=0");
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

  // 3. send an accepted message -> 201 + WS envelope
  const send = await api("/api/matches/demo/chat", {
    method: "POST",
    token,
    body: { text: "What an over!" },
  });
  assert(send.status === 201, `chat failed: ${send.status} ${JSON.stringify(send.body)}`);
  assert(send.body.message && send.body.message.id, "message id missing");
  console.log("chat 201 OK:", JSON.stringify(send.body.message.text));

  let env = null;
  for (let i = 0; i < 60 && !env; i++) {
    env = wsMsgs.find((m) => m.type === "chat");
    if (!env) await new Promise((r) => setTimeout(r, 50));
  }
  assert(env, "no chat envelope over WS within 3s");
  assert(env.text === "What an over!", "wrong chat text on WS");
  console.log("ws chat fan-out OK:", env.name, "-", env.text);

  // 4. blocklisted message -> 422, nothing broadcast
  const before = wsMsgs.filter((m) => m.type === "chat").length;
  const bad = await api("/api/matches/demo/chat", {
    method: "POST",
    token,
    body: { text: "you are an idiot" },
  });
  assert(bad.status === 422 && bad.body.error === "flagged", `expected 422 flagged, got ${bad.status}`);
  console.log("moderation 422 OK:", bad.body.message);
  await new Promise((r) => setTimeout(r, 300));
  assert(wsMsgs.filter((m) => m.type === "chat").length === before, "flagged message was broadcast!");
  console.log("flagged message correctly NOT broadcast");

  // 5. rate limit: the rate limiter runs BEFORE moderation, so the 422 above
  //    already consumed a slot (2 used) -> 3 more allowed, then 429.
  for (let i = 0; i < 3; i++) {
    const r = await api("/api/matches/demo/chat", {
      method: "POST",
      token,
      body: { text: `flood ${i}` },
    });
    assert(r.status === 201, `expected 201 for message ${i + 3}, got ${r.status} ${JSON.stringify(r.body)}`);
  }
  const blocked = await api("/api/matches/demo/chat", {
    method: "POST",
    token,
    body: { text: "flood 3" },
  });
  assert(blocked.status === 429, `expected 429, got ${blocked.status}`);
  assert(blocked.body.error === "rate_limited", `expected rate_limited, got ${blocked.body.error}`);
  console.log("rate limit 429 OK, Retry-After =", blocked.headers.get("retry-after"));

  // 6. history endpoint returns what we sent (4 accepted: 1 chat + 3 floods)
  const hist = await api("/api/matches/demo/chat");
  assert(hist.status === 200, `history failed: ${hist.status}`);
  const mine = hist.body.messages.filter((m) => m.userId === signup.body.user.id);
  assert(mine.length === 4, `expected 4 stored messages, got ${mine.length}`);
  console.log("history OK:", mine.length, "messages stored");

  ws.close();
  console.log("PHASE6 SMOKE PASS");
  process.exit(0);
})().catch((e) => {
  console.error("PHASE6 SMOKE FAIL:", e.message);
  process.exit(1);
});
