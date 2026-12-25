import { describe, it, expect, beforeAll, afterAll } from "vitest";
import request from "supertest";
import { app, initDb, closeDb, signupFan, loginAdmin } from "./helpers";

beforeAll(async () => {
  await initDb();
});
afterAll(async () => {
  await closeDb();
});

describe("role enforcement (M1)", () => {
  it("admin token passes requireRole('admin')", async () => {
    const admin = await loginAdmin();
    const res = await request(app).get("/api/auth/admin-only").set("Authorization", `Bearer ${admin.token}`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true });
  });

  it("fan token is rejected with 403", async () => {
    const fan = await signupFan();
    const res = await request(app).get("/api/auth/admin-only").set("Authorization", `Bearer ${fan.token}`);
    expect(res.status).toBe(403);
    expect(res.body.error).toBe("forbidden");
  });

  it("no token is rejected with 401", async () => {
    const res = await request(app).get("/api/auth/admin-only");
    expect(res.status).toBe(401);
  });

  it("a garbage token is rejected with 401", async () => {
    const res = await request(app).get("/api/auth/admin-only").set("Authorization", "Bearer not.a.jwt");
    expect(res.status).toBe(401);
  });
});
