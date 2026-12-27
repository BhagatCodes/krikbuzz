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
    // Env is authoritative for the seeded admin: an account that signed up with
    // this email first would otherwise keep its own password (and never work
    // with ADMIN_PASSWORD). Assignment triggers the pre-save bcrypt hook.
    const needsRole = existing.role !== "admin";
    const needsPassword = !(await existing.comparePassword(config.adminPassword));
    if (needsRole || needsPassword) {
      existing.role = "admin";
      if (needsPassword) existing.password = config.adminPassword;
      await existing.save();
      console.log(`[seed] admin account updated: ${email}`);
    }
    return;
  }
  await User.create({ email, name: "Admin", password: config.adminPassword, role: "admin" });
  console.log(`[seed] admin account ready: ${email}`);
}
