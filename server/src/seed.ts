import { User } from "./models/user";
import { config } from "./config";

/** Seed (or update) the admin account from env. M1: admins are never created via signup. */
export async function seedAdmin(): Promise<void> {
  if (!config.adminEmail || !config.adminPassword) {
    console.warn("[seed] ADMIN_EMAIL / ADMIN_PASSWORD not set - no admin account seeded.");
    return;
  }
  const email = config.adminEmail.toLowerCase();
  const existing = await User.findOne({ email }).select("+password");
  if (existing) {
    if (existing.role !== "admin") {
      existing.role = "admin";
      await existing.save();
    }
    return;
  }
  await User.create({ email, name: "Admin", password: config.adminPassword, role: "admin" });
  console.log(`[seed] admin account ready: ${email}`);
}
