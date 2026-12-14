// Flock & Fund: one-time seed for the hosted server, so App Store review has a church to look at.
// Loads B1's made-up demo churches (Grace Community Church etc.), then replaces the demo logins,
// whose password is public in this repo, with a review login from REVIEW_EMAIL / REVIEW_PASSWORD.
// Safe to run twice: it stops if the demo church is already there.
// Run: REVIEW_EMAIL=... REVIEW_PASSWORD=... npx tsx tools/flockandfund-review-seed.ts
import crypto from "crypto";
import bcrypt from "bcryptjs";
import mysql from "mysql2/promise";
import { DatabaseUrlParser } from "../src/shared/helpers/DatabaseUrlParser.js";
import { initializeDatabases } from "./initdb.js";

async function main() {
  const email = (process.env.REVIEW_EMAIL || "").trim().toLowerCase();
  const password = process.env.REVIEW_PASSWORD || "";
  if (!email || password.length < 12) throw new Error("Set REVIEW_EMAIL and a REVIEW_PASSWORD of 12+ characters.");

  const cfg = DatabaseUrlParser.parseConnectionString(process.env.MEMBERSHIP_CONNECTION_STRING || "");
  const db = await mysql.createConnection({ host: cfg.host, port: cfg.port || 3306, user: cfg.user, password: cfg.password, database: cfg.database });
  try {
    const [rows] = await db.query("SELECT id FROM churches WHERE id = 'CHU00000001'");
    if ((rows as unknown[]).length > 0) {
      console.log("Demo church already loaded; nothing to do.");
      return;
    }
    // Loading the demo rewrites tables, so it only ever runs on a server nobody has used yet.
    const [anyChurch] = await db.query("SELECT COUNT(*) AS n FROM churches");
    const [anyUser] = await db.query("SELECT COUNT(*) AS n FROM users");
    if ((anyChurch as { n: number }[])[0].n > 0 || (anyUser as { n: number }[])[0].n > 0) throw new Error("This database already has churches or logins. The demo is only loaded into an empty one.");
    await initializeDatabases({ demoOnly: true });

    const reviewHash = bcrypt.hashSync(password, 10);
    await db.execute("UPDATE users SET email = ?, password = ?, displayName = 'App Review', firstName = 'App', lastName = 'Review' WHERE email = 'demo@b1.church'", [email, reviewHash]);
    // Every other demo login shares the same public password: give each its own random one and an unreachable email.
    // Every login the demo data made, whatever its address (one is lessons-admin@demo.churchapps.org).
    const [others] = await db.query("SELECT id, email FROM users WHERE email <> ?", [email]);
    for (const u of others as { id: string; email: string }[]) {
      const lockedHash = bcrypt.hashSync(crypto.randomBytes(32).toString("hex"), 10);
      await db.execute("UPDATE users SET email = ?, password = ? WHERE id = ?", [`${String(u.email).split("@")[0]}-${u.id}@demo.invalid`.toLowerCase(), lockedHash, u.id]);
    }
    // populateData.sql makes the demo user a Server Admin (churchId 0) of the whole server; the review login is only a church admin.
    await db.execute("DELETE FROM roleMembers WHERE churchId = '0' AND userId = (SELECT id FROM users WHERE email = ?)", [email]);
    const [left] = await db.query("SELECT COUNT(*) AS n FROM users WHERE email <> ? AND email NOT LIKE '%@demo.invalid'", [email]);
    const [admins] = await db.query("SELECT COUNT(*) AS n FROM roleMembers WHERE churchId = '0'");
    console.log("Review login set. Other working logins left:", (left as { n: number }[])[0].n, "· Server admins:", (admins as { n: number }[])[0].n);
  } finally {
    await db.end();
  }
}

main().then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
