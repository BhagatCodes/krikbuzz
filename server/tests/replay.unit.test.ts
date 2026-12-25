import { describe, it, expect, afterEach } from "vitest";
import type { WebSocket } from "ws";
import { replayPlan, replayDecision } from "../src/realtime/attach";
import { Hub } from "../src/realtime/hub";

describe("replayPlan (M3 pure logic)", () => {
  it("replays everything after since", () => {
    expect(replayPlan(5, 10)).toEqual({ from: 5, lastSent: 5 });
    expect(replayPlan(0, 3)).toEqual({ from: 0, lastSent: 0 });
  });

  it("clamps a since beyond the server tip (client ahead of server)", () => {
    expect(replayPlan(999, 10)).toEqual({ from: 10, lastSent: 10 });
  });

  it("fresh connect (since=null) starts at the tip: live only", () => {
    expect(replayPlan(null, 10)).toEqual({ from: 10, lastSent: 10 });
    expect(replayPlan(null, 0)).toEqual({ from: 0, lastSent: 0 });
  });

  it("negative since is treated as 0", () => {
    expect(replayPlan(-3, 10)).toEqual({ from: 0, lastSent: 0 });
  });
});

describe("replayDecision (M3 duplicate dropping)", () => {
  it("sends only seqs strictly above the last delivered", () => {
    expect(replayDecision(6, 5)).toBe("send");
    expect(replayDecision(5, 5)).toBe("duplicate");
    expect(replayDecision(4, 5)).toBe("duplicate");
  });
});

/* ---------------- hub buffer flush ---------------- */

interface FakeWs {
  readyState: number;
  bufferedAmount: number;
  sent: string[];
  on: (ev: string, cb: (...args: unknown[]) => void) => void;
  send: (s: string) => void;
  ping: () => void;
  terminate: () => void;
  close: () => void;
}

function fakeWs(): FakeWs {
  return {
    readyState: 1, // OPEN
    bufferedAmount: 0,
    sent: [],
    on: () => undefined,
    send(s: string) {
      this.sent.push(s);
    },
    ping: () => undefined,
    terminate: () => undefined,
    close: () => undefined,
  };
}

const ball = (seq: number) => JSON.stringify({ type: "ball", seq });
const chat = (text: string) => JSON.stringify({ type: "chat", text });

describe("hub replay buffering (M3)", () => {
  const h = new Hub();
  afterEach(() => h.closeAll());

  it("buffers live balls during replay and drops duplicate seqs on flush", () => {
    const client = h.add("m1", fakeWs() as unknown as WebSocket);
    // live balls arriving while the DB replay is in flight:
    h.broadcast("m1", ball(4));
    h.broadcast("m1", ball(5));
    h.broadcast("m1", chat("hello"));
    h.broadcast("m1", ball(6));

    // replay from the DB delivered up to seq 5 -> ball 4 and 5 are dupes
    h.markLive(client, 5);

    const sent = (client.ws as unknown as FakeWs).sent;
    // arrival order is preserved: non-ball messages are forwarded as-is,
    // balls at or below lastSent are dropped as duplicates
    expect(sent).toEqual([chat("hello"), ball(6)]);
    expect(client.buffering).toBe(false);
  });

  it("forwards everything buffered when replay delivered nothing new", () => {
    const client = h.add("m2", fakeWs() as unknown as WebSocket);
    h.broadcast("m2", ball(7));
    h.markLive(client, 6);
    expect((client.ws as unknown as FakeWs).sent).toEqual([ball(7)]);
  });

  it("sends directly once live", () => {
    const client = h.add("m3", fakeWs() as unknown as WebSocket);
    h.markLive(client, 0);
    h.broadcast("m3", ball(1));
    expect((client.ws as unknown as FakeWs).sent).toEqual([ball(1)]);
  });

  it("keeps separate rooms isolated", () => {
    const a = h.add("mA", fakeWs() as unknown as WebSocket);
    const b = h.add("mB", fakeWs() as unknown as WebSocket);
    h.markLive(a, 0);
    h.markLive(b, 0);
    h.broadcast("mA", ball(1));
    expect((a.ws as unknown as FakeWs).sent).toHaveLength(1);
    expect((b.ws as unknown as FakeWs).sent).toHaveLength(0);
  });
});
