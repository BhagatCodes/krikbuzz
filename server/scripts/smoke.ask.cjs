/* Phase 7 E2E smoke: Ask answers from live data + commentary over WS (Vite proxy). */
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
  // 1. signup (for a per-fan ask budget)
  const signup = await api("/api/auth/signup", {
    method: "POST",
    body: { email: `p7-${Date.now()}@t.dev`, password: "Password1", name: "Ask Fan" },
  });
  assert(signup.status === 201, `signup failed: ${signup.status}`);
  const token = signup.body.token;
  console.log("signup OK");

  // 2. the live score straight from the API, to compare against the answer
  const m = await api("/api/matches");
  const demo = m.body.matches.find((x) => x.id === "demo");
  assert(demo, "demo match missing");
  const expected = `${demo.score.runs}/${demo.score.wickets}`;
  console.log("live score:", expected, "overs:", demo.overs);

  // 3. Ask: the answer must carry the REAL score. The demo advances every
  //    2.5s, so re-fetch and re-ask a few times to avoid racing the ticker.
  let askBody = null;
  for (let attempt = 0; attempt < 4 && !askBody; attempt++) {
    const snap = await api("/api/matches");
    const live = snap.body.matches.find((x) => x.id === "demo");
    const want = `${live.score.runs}/${live.score.wickets}`;
    const r = await api("/api/matches/demo/ask", {
      method: "POST",
      token,
      body: { question: "what is the score?" },
    });
    assert(r.status === 200, `ask failed: ${r.status} ${JSON.stringify(r.body)}`);
    if (r.body.answer.includes(want)) askBody = { answer: r.body.answer, want };
    else console.log(`score drifted (${want} vs answer), retrying...`);
  }
  assert(askBody, "could not observe a stable score match after 4 attempts");
  assert(typeof askBody.answer === "string", "answer missing");
  console.log("ask/score OK:", askBody.answer.slice(0, 110));

  // 4. other intents
  for (const q of ["who is the top scorer?", "show the leaderboard", "tell me a joke"]) {
    const r = await api("/api/matches/demo/ask", { method: "POST", token, body: { question: q } });
    assert(r.status === 200, `ask "${q}" failed: ${r.status}`);
    assert(typeof r.body.answer === "string" && r.body.answer.length > 10, `empty answer for "${q}"`);
    console.log(`ask/${q.slice(0, 20)} OK:`, r.body.answer.slice(0, 80));
  }

  // 5. rate limit: 10/min per fan
  let saw429 = false;
  for (let i = 0; i < 8; i++) {
    const r = await api("/api/matches/demo/ask", {
      method: "POST",
      token,
      body: { question: `what is the score? ${i}` },
    });
    if (r.status === 429) {
      saw429 = true;
      assert(r.body.error === "rate_limited", "wrong 429 body");
      console.log("ask rate limit 429 OK after", i + 4, "questions");
      break;
    }
    assert(r.status === 200, `unexpected ${r.status} while flooding`);
  }
  assert(saw429, "ask rate limit never triggered within 8 extra questions");

  // 6. commentary arrives over WS (template fallback without an API key)
  const msgs = [];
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
  ws.on("message", (raw) => msgs.push(JSON.parse(raw.toString())));
  console.log("ws connected, waiting for commentary...");

  let comm = null;
  for (let i = 0; i < 40 && !comm; i++) {
    comm = msgs.find((x) => x.type === "commentary");
    if (!comm) await new Promise((r) => setTimeout(r, 250));
  }
  assert(comm, "no commentary envelope within 10s");
  assert(typeof comm.seq === "number", "commentary seq missing");
  assert(typeof comm.text === "string" && comm.text.length > 10, "commentary text missing");
  assert(typeof comm.fallback === "boolean", "commentary fallback flag missing");
  console.log(`commentary OK (seq ${comm.seq}, fallback=${comm.fallback}):`, comm.text);

  // 7. the commentary must never contain a link or markup (validated output)
  assert(!/https?:\/\//.test(comm.text), "commentary contains a link");
  assert(!/[<>]/.test(comm.text), "commentary contains markup");
  console.log("commentary passes safety checks");

  ws.close();
  console.log("PHASE7 SMOKE PASS");
  process.exit(0);
})().catch((e) => {
  console.error("PHASE7 SMOKE FAIL:", e.message);
  process.exit(1);
});
