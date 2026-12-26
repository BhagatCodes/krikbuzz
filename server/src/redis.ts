/**
 * Redis abstraction: pub/sub + locks.
 *
 * - REDIS_URL set   -> real Redis via ioredis (production / multi-instance).
 * - REDIS_URL blank -> in-process shim with identical semantics (dev/test).
 *
 * Both implementations preserve per-channel ordering and deliver a publisher
 * its own messages, so code paths are identical either way (G1-ready).
 */
import { EventEmitter } from "events";
import { config } from "./config";

export interface PubSub {
  publish(channel: string, message: string): Promise<number>;
  subscribe(channel: string, handler: (message: string) => void): Promise<void>;
  /** Distributed lock (G1: only one instance runs the simulator). TTL-based. */
  acquireLock(key: string, ttlMs: number): Promise<string | null>;
  /**
   * Extend a lease we still own. Returns false when the token no longer
   * matches (expired, or another instance took over) - the caller must then
   * stop acting as leader.
   */
  renewLock(key: string, token: string, ttlMs: number): Promise<boolean>;
  releaseLock(key: string, token: string): Promise<void>;
  close(): Promise<void>;
  readonly kind: "redis" | "memory";
}

/* ------------------------- in-process shim ------------------------- */

class MemoryPubSub implements PubSub {
  readonly kind = "memory" as const;
  private ee = new EventEmitter();
  private locks = new Map<string, { token: string; expiresAt: number }>();

  constructor() {
    this.ee.setMaxListeners(10000);
  }

  async publish(channel: string, message: string): Promise<number> {
    const handlers = this.ee.listeners(channel);
    // Deliver asynchronously to mirror Redis behaviour (no re-entrancy).
    setImmediate(() => {
      for (const h of handlers) (h as (m: string) => void)(message);
    });
    return handlers.length;
  }

  async subscribe(channel: string, handler: (message: string) => void): Promise<void> {
    this.ee.on(channel, handler);
  }

  async acquireLock(key: string, ttlMs: number): Promise<string | null> {
    const now = Date.now();
    const held = this.locks.get(key);
    if (held && held.expiresAt > now) return null;
    const token = `${now}-${Math.random().toString(36).slice(2)}`;
    this.locks.set(key, { token, expiresAt: now + ttlMs });
    return token;
  }

  async releaseLock(key: string, token: string): Promise<void> {
    const held = this.locks.get(key);
    if (held && held.token === token) this.locks.delete(key);
  }

  async renewLock(key: string, token: string, ttlMs: number): Promise<boolean> {
    const now = Date.now();
    const held = this.locks.get(key);
    if (!held || held.expiresAt <= now) {
      if (held) this.locks.delete(key);
      return false;
    }
    if (held.token !== token) return false; // someone else took over
    held.expiresAt = now + ttlMs;
    return true;
  }

  async close(): Promise<void> {
    this.ee.removeAllListeners();
    this.locks.clear();
  }
}

/* --------------------------- real Redis ---------------------------- */

class RedisPubSub implements PubSub {
  readonly kind = "redis" as const;
  private publisher: import("ioredis").Redis;
  private subscriber: import("ioredis").Redis;
  private handlers = new Map<string, Set<(m: string) => void>>();

  constructor(publisher: import("ioredis").Redis, subscriber: import("ioredis").Redis) {
    this.publisher = publisher;
    this.subscriber = subscriber;
  }

  async publish(channel: string, message: string): Promise<number> {
    return this.publisher.publish(channel, message);
  }

  async subscribe(channel: string, handler: (message: string) => void): Promise<void> {
    let set = this.handlers.get(channel);
    if (!set) {
      set = new Set();
      this.handlers.set(channel, set);
      await this.subscriber.subscribe(channel);
    }
    set.add(handler);
    if (this.subscriber.listeners("message").length === 0) {
      this.subscriber.on("message", (ch: string, msg: string) => {
        const hs = this.handlers.get(ch);
        if (hs) for (const h of hs) h(msg);
      });
    }
  }

  async acquireLock(key: string, ttlMs: number): Promise<string | null> {
    const token = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const res = await this.publisher.set(key, token, "PX", ttlMs, "NX");
    return res === "OK" ? token : null;
  }

  async releaseLock(key: string, token: string): Promise<void> {
    // Compare-and-delete so we never release someone else's expired lock.
    const script = `if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) else return 0 end`;
    await this.publisher.eval(script, 1, key, token);
  }

  async renewLock(key: string, token: string, ttlMs: number): Promise<boolean> {
    // Compare-and-pexpire: only the current owner may extend the lease.
    const script = `if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("pexpire", KEYS[1], ARGV[2]) else return 0 end`;
    const res = await this.publisher.eval(script, 1, key, token, String(ttlMs));
    return res === 1;
  }

  async close(): Promise<void> {
    await Promise.allSettled([this.publisher.quit(), this.subscriber.quit()]);
  }
}

/* ---------------------------- factory ------------------------------ */

let instance: PubSub | null = null;
let starting: Promise<PubSub> | null = null;

export async function getPubSub(): Promise<PubSub> {
  if (instance) return instance;
  if (starting) return starting;
  starting = (async () => {
    if (config.redisUrl) {
      const { default: Redis } = await import("ioredis");
      const publisher = new Redis(config.redisUrl, { maxRetriesPerRequest: 3, lazyConnect: false });
      const subscriber = new Redis(config.redisUrl, { maxRetriesPerRequest: 3, lazyConnect: false });
      publisher.on("error", (e) => console.error("[redis] publisher error:", e.message));
      subscriber.on("error", (e) => console.error("[redis] subscriber error:", e.message));
      instance = new RedisPubSub(publisher, subscriber);
      console.log("[pubsub] using Redis");
    } else {
      instance = new MemoryPubSub();
      console.log("[pubsub] REDIS_URL not set - using in-process pub/sub shim");
    }
    return instance;
  })();
  try {
    return await starting;
  } finally {
    starting = null;
  }
}

export async function closePubSub(): Promise<void> {
  if (instance) {
    await instance.close();
    instance = null;
  }
}
