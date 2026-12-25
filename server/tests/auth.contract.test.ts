import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import request from "supertest";
import { app, initDb, closeDb, wipeKeepingAdmin, signupFan, loginAdmin } from "./helpers";

beforeAll(async () => {
  await initDb();
});
afterAll(async () => {
  await closeDb();
});
beforeEach(async () => {
  await wipeKeepingAdmin();
});

describe("GET /api/health", () => {
  it("returns { status: 'ok' }", async () => {
    const res = await request(app).get("/api/health");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: "ok" });
  });
});

describe("POST /api/auth/signup", () => {
  it("creates a fan and returns { token, user }", async () => {
    const res = await request(app)
      .post("/api/auth/signup")
      .send({ email: "a@b.com", password: "Password1", name: "Alice" });
    expect(res.status).toBe(201);
    expect(typeof res.body.token).toBe("string");
    expect(res.body.user).toMatchObject({ email: "a@b.com", name: "Alice", role: "fan" });
    expect(res.body.user).not.toHaveProperty("password");
  });

  it("ALWAYS creates a fan even when the body asks for admin (M1)", async () => {
    const res = await request(app)
      .post("/api/auth/signup")
      .send({ email: "evil@b.com", password: "Password1", name: "Eve", role: "admin" });
    expect(res.status).toBe(201);
    expect(res.body.user.role).toBe("fan");
  });

  it("rejects duplicate emails with 409", async () => {
    await request(app).post("/api/auth/signup").send({ email: "dup@b.com", password: "Password1", name: "A" });
    const res = await request(app)
      .post("/api/auth/signup")
      .send({ email: "dup@b.com", password: "Password1", name: "B" });
    expect(res.status).toBe(409);
  });

  it("validates the body with zod (400 on bad input)", async () => {
    const res = await request(app).post("/api/auth/signup").send({ email: "not-an-email", password: "x" });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("validation");
  });
});

describe("POST /api/auth/login", () => {
  it("logs in and returns { token, user } without a password hash", async () => {
    await request(app).post("/api/auth/signup").send({ email: "l@b.com", password: "Password1", name: "L" });
    const res = await request(app).post("/api/auth/login").send({ email: "l@b.com", password: "Password1" });
    expect(res.status).toBe(200);
    expect(typeof res.body.token).toBe("string");
    expect(res.body.user.role).toBe("fan");
    expect(JSON.stringify(res.body)).not.toMatch(/\$2[aby]\$/); // no bcrypt hash anywhere
  });

  it("rejects a wrong password with 401", async () => {
    await request(app).post("/api/auth/signup").send({ email: "w@b.com", password: "Password1", name: "W" });
    const res = await request(app).post("/api/auth/login").send({ email: "w@b.com", password: "WrongPass1" });
    expect(res.status).toBe(401);
  });
});

describe("Bearer auth + roles (M1)", () => {
  it("rejects missing/invalid tokens with 401", async () => {
    expect((await request(app).get("/api/auth/me")).status).toBe(401);
    expect(
      (await request(app).get("/api/auth/me").set("Authorization", "Bearer nope")).status
    ).toBe(401);
  });

  it("fans get 403 on an admin-only route; admins get 200", async () => {
    const fan = await signupFan();
    const admin = await loginAdmin();

    const fanRes = await request(app).get("/api/auth/admin-only").set("Authorization", `Bearer ${fan.token}`);
    expect(fanRes.status).toBe(403);

    const adminRes = await request(app).get("/api/auth/admin-only").set("Authorization", `Bearer ${admin.token}`);
    expect(adminRes.status).toBe(200);
    expect(admin.role).toBe("admin");
  });

  it("expires JWTs (no infinite tokens)", async () => {
    const fan = await signupFan();
    const [, payload] = fan.token.split(".");
    const json = JSON.parse(Buffer.from(payload, "base64url").toString());
    expect(typeof json.exp).toBe("number");
    expect(json.exp).toBeGreaterThan(Math.floor(Date.now() / 1000));
  });
});

describe("rate limits", () => {
  it("rate-limits login attempts with 429", async () => {
    await request(app).post("/api/auth/signup").send({ email: "rl@b.com", password: "Password1", name: "RL" });
    let saw429 = false;
    for (let i = 0; i < 30; i++) {
      const res = await request(app).post("/api/auth/login").send({ email: "rl@b.com", password: "nope" });
      if (res.status === 429) {
        saw429 = true;
        expect(res.headers["retry-after"]).toBeDefined();
        break;
      }
    }
    expect(saw429).toBe(true);
  });
});
