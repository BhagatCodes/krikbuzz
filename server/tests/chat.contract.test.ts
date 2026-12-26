import { describe, it, expect, beforeAll, afterAll } from "vitest";
import http from "http";
import type { AddressInfo } from "net";
import WebSocket from "ws";
import request from "supertest";
import { app, initDb, closeDb, signupFan, loginAdmin, wipeKeepingAdmin } from "./helpers";
import { attachRealtime } from "../src/realtime/attach";
import { Match } from "../src/models/match";
import { ChatMessage } from "../src/models/chatMessage";
import { closePubSub } from "../src/redis";

const MATCH_ID = "chat-contract";

let server: http.Server;
let realtime: ReturnType<typeof attachRealtime>;
let wsBase: string;

function connect(query: string): Promise<{ ws: WebSocket; msgs: Record<string, unknown>[] }> {
  const msgs: Record<string, unknown>[] = [];
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${wsBase}/ws?${query}`);
    ws.on("message", (data) => msgs.push(JSON.parse(data.toString())));
    ws.on("open", () => resolve({ ws, msgs }));
    ws.on("error", reject);
  });
}

async function waitFor(
  msgs: Record<string, unknown>[],
  pred: (m: Record<string, unknown>) => boolean,
  timeoutMs = 4000
): Promise<Record<string, unknown> | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const hit = msgs.find(pred);
    if (hit) return hit;
    await new Promise((r) => setTimeout(r, 25));
  }
  return null;
}

beforeAll(async () => {
  await initDb();
  await wipeKeepingAdmin();
  await Match.create({
    _id: MATCH_ID,
    title: "Chat Test",
    teamA: "Alpha",
    teamB: "Beta",
    venue: "Test Ground",
    status: "live",
  });

  server = http.createServer(app);
  realtime = attachRealtime(server);
  await realtime.start();
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const port = (server.address() as AddressInfo).port;
  wsBase = `ws://127.0.0.1:${port}`;
});

afterAll(async () => {
  await realtime.stop();
  await closePubSub();
  server.close();
  await closeDb();
});

describe("POST /api/matches/:id/chat (M5 contract)", () => {
  it("401s without a token", async () => {
    const res = await request(app).post(`/api/matches/${MATCH_ID}/chat`).send({ text: "hello" });
    expect(res.status).toBe(401);
  });

  it("400s on empty or whitespace text (zod)", async () => {
    const fan = await signupFan("chatempty");
    for (const text of ["", "   ", "\n\t "]) {
      const res = await request(app)
        .post(`/api/matches/${MATCH_ID}/chat`)
        .set("Authorization", `Bearer ${fan.token}`)
        .send({ text });
      expect(res.status).toBe(400);
      expect(res.body.error).toBe("validation");
    }
  });

  it("400s when text is over 500 characters", async () => {
    const fan = await signupFan("chatlong");
    const res = await request(app)
      .post(`/api/matches/${MATCH_ID}/chat`)
      .set("Authorization", `Bearer ${fan.token}`)
      .send({ text: "x".repeat(501) });
    expect(res.status).toBe(400);
  });

  it("404s for an unknown match", async () => {
    const fan = await signupFan("chatghost");
    const res = await request(app)
      .post("/api/matches/ghost/chat")
      .set("Authorization", `Bearer ${fan.token}`)
      .send({ text: "hello" });
    expect(res.status).toBe(404);
  });

  it("201s and persists the message with the sender's name", async () => {
    const fan = await signupFan("chatok");
    const res = await request(app)
      .post(`/api/matches/${MATCH_ID}/chat`)
      .set("Authorization", `Bearer ${fan.token}`)
      .send({ text: "What a shot!" });
    expect(res.status).toBe(201);
    expect(res.body.message).toMatchObject({ userId: fan.id, text: "What a shot!" });
    expect(typeof res.body.message.id).toBe("string");
    expect(typeof res.body.message.ts).toBe("string");

    const stored = await ChatMessage.findById(res.body.message.id).lean();
    expect(stored).not.toBeNull();
    expect(stored!.matchId).toBe(MATCH_ID);
    expect(typeof stored!.name).toBe("string");
    expect(stored!.name.length).toBeGreaterThan(0); // display name captured at send time
    expect(stored!.userId).toBe(fan.id);
  });

  it("422s on blocklisted abuse with a human reason", async () => {
    const fan = await signupFan("chatbad");
    const res = await request(app)
      .post(`/api/matches/${MATCH_ID}/chat`)
      .set("Authorization", `Bearer ${fan.token}`)
      .send({ text: "you are an idiot" });
    expect(res.status).toBe(422);
    expect(res.body.error).toBe("flagged");
    expect(res.body.message).toMatch(/abusive/i);

    // nothing was stored
    const count = await ChatMessage.countDocuments({ matchId: MATCH_ID, text: "you are an idiot" });
    expect(count).toBe(0);
  });

  it("422s on link-spam", async () => {
    const fan = await signupFan("chatspam");
    const res = await request(app)
      .post(`/api/matches/${MATCH_ID}/chat`)
      .set("Authorization", `Bearer ${fan.token}`)
      .send({ text: "see https://a.com and https://b.com now" });
    expect(res.status).toBe(422);
    expect(res.body.error).toBe("flagged");
  });

  it("lets a fan and an admin both chat (roles)", async () => {
    const fan = await signupFan("chatrole");
    const admin = await loginAdmin();

    const a = await request(app)
      .post(`/api/matches/${MATCH_ID}/chat`)
      .set("Authorization", `Bearer ${fan.token}`)
      .send({ text: "fan message here" });
    expect(a.status).toBe(201);

    const b = await request(app)
      .post(`/api/matches/${MATCH_ID}/chat`)
      .set("Authorization", `Bearer ${admin.token}`)
      .send({ text: "admin message here" });
    expect(b.status).toBe(201);
    expect(b.body.message.userId).toBe(admin.id);
  });

  it("429s the 6th message inside 10s (5/10s sliding) with Retry-After", async () => {
    const fan = await signupFan("chatspam2");
    const send = (text: string) =>
      request(app)
        .post(`/api/matches/${MATCH_ID}/chat`)
        .set("Authorization", `Bearer ${fan.token}`)
        .send({ text });

    for (let i = 0; i < 5; i++) {
      const res = await send(`flood message ${i}`);
      expect(res.status).toBe(201);
    }

    const blocked = await send("flood message 6");
    expect(blocked.status).toBe(429);
    expect(blocked.body.error).toBe("rate_limited");
    expect(Number(blocked.headers["retry-after"])).toBeGreaterThan(0);

    // a different fan is unaffected (budget is per fan)
    const other = await signupFan("chatsafe");
    const ok = await request(app)
      .post(`/api/matches/${MATCH_ID}/chat`)
      .set("Authorization", `Bearer ${other.token}`)
      .send({ text: "I can still talk" });
    expect(ok.status).toBe(201);
  });
});

describe("chat fan-out over WS (M5)", () => {
  it("broadcasts an accepted message to every fan of the match", async () => {
    const { ws, msgs } = await connect(`matchId=${MATCH_ID}&since=0`);
    await waitFor(msgs, (m) => m.type === "ready");

    const fan = await signupFan("chatws");
    const res = await request(app)
      .post(`/api/matches/${MATCH_ID}/chat`)
      .set("Authorization", `Bearer ${fan.token}`)
      .send({ text: "broadcast me" });
    expect(res.status).toBe(201);

    const env = await waitFor(msgs, (m) => m.type === "chat");
    expect(env).toBeTruthy();
    expect(env).toMatchObject({ type: "chat", text: "broadcast me", userId: fan.id });
    expect(typeof (env as { id: string }).id).toBe("string");
    ws.close();
  });

  it("does NOT broadcast a message that moderation rejects", async () => {
    const { ws, msgs } = await connect(`matchId=${MATCH_ID}&since=0`);
    await waitFor(msgs, (m) => m.type === "ready");
    const before = msgs.filter((m) => m.type === "chat").length;

    const fan = await signupFan("chatwsbad");
    const res = await request(app)
      .post(`/api/matches/${MATCH_ID}/chat`)
      .set("Authorization", `Bearer ${fan.token}`)
      .send({ text: "you are an idiot" });
    expect(res.status).toBe(422);

    await new Promise((r) => setTimeout(r, 300));
    const after = msgs.filter((m) => m.type === "chat").length;
    expect(after).toBe(before);
    ws.close();
  });
});

describe("GET /api/matches/:id/chat (extra: history bootstrap)", () => {
  it("returns recent messages oldest-first", async () => {
    await wipeKeepingAdmin();
    await Match.create({
      _id: MATCH_ID,
      title: "Chat History",
      teamA: "Alpha",
      teamB: "Beta",
      venue: "Test Ground",
      status: "live",
    }).catch(() => undefined);

    const fan = await signupFan("chathist");
    for (const text of ["first", "second", "third"]) {
      const r = await request(app)
        .post(`/api/matches/${MATCH_ID}/chat`)
        .set("Authorization", `Bearer ${fan.token}`)
        .send({ text });
      expect(r.status).toBe(201);
    }

    const res = await request(app).get(`/api/matches/${MATCH_ID}/chat`);
    expect(res.status).toBe(200);
    expect(res.body.messages.map((m: { text: string }) => m.text)).toEqual(["first", "second", "third"]);
    expect(typeof res.body.messages[0].ts).toBe("string");
  });

  it("404s for an unknown match", async () => {
    const res = await request(app).get("/api/matches/ghost/chat");
    expect(res.status).toBe(404);
  });
});
