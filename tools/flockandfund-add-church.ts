// Flock & Fund: add a pilot church while church sign-up is closed (CHURCH_SIGNUP=closed).
// Does what POST /membership/churches/add does (church, roles, email approval, currency), with OWNER_EMAIL as the
// church's first admin. An owner with no login yet gets one with an unusable password: they set their own with
// "Forgot password" on the staff site, so no password ever passes through this tool or its logs.
// Safe to run twice. If the church already exists, the owner is added to its Domain Admins and All Members instead.
// Run: CHURCH_NAME=... CHURCH_CITY=... CHURCH_STATE=IL OWNER_EMAIL=... OWNER_FIRST=... [OWNER_LAST=...] [CHURCH_TIMEZONE=America/Chicago] npx tsx tools/flockandfund-add-church.ts
// Needs only MEMBERSHIP_CONNECTION_STRING. Inside Railway, run it as a one-off service (see docs/ios-release.md, "Hosting").
import "reflect-metadata";
import crypto from "crypto";
import bcrypt from "bcryptjs";
import { Environment } from "../src/shared/helpers/Environment.js";
import { KyselyPool } from "../src/shared/infrastructure/KyselyPool.js";
import { RepoManager } from "../src/shared/infrastructure/index.js";
import type { Repos } from "../src/modules/membership/repositories/index.js";
import { ChurchHelper } from "../src/modules/membership/helpers/ChurchHelper.js";
import { RoleHelper } from "../src/modules/membership/helpers/RoleHelper.js";
import { ChurchClock } from "../src/shared/helpers/ChurchClock.js";
import { CurrencyDefaults } from "../src/shared/helpers/CurrencyDefaults.js";
import { TimezoneHelper } from "../src/modules/messaging/helpers/TimezoneHelper.js";

function need(name: string): string {
  const v = (process.env[name] || "").trim();
  if (!v) throw new Error(`Set ${name}.`);
  return v;
}

async function main() {
  const name = need("CHURCH_NAME");
  const city = need("CHURCH_CITY");
  const state = need("CHURCH_STATE");
  const country = (process.env.CHURCH_COUNTRY || "US").trim();
  const email = need("OWNER_EMAIL").toLowerCase();
  const firstName = need("OWNER_FIRST");
  const lastName = (process.env.OWNER_LAST || "").trim();

  // Everything filed by calendar day (gifts, check-in, plans) reads this; new churches used to be saved without one.
  const timeZone = TimezoneHelper.usable(process.env.CHURCH_TIMEZONE?.trim() || ChurchClock.DEFAULT_ZONE);
  if (!timeZone) throw new Error("CHURCH_TIMEZONE is not a time zone name. Use one like America/Chicago.");

  await Environment.initializeDatabaseConnections({} as never);
  const repos = await RepoManager.getRepos<Repos>("membership");

  let user = await repos.user.loadByEmail(email);
  if (!user) {
    const unusable = bcrypt.hashSync(crypto.randomBytes(32).toString("hex"), 10);
    user = await repos.user.save({ email, password: unusable, firstName, lastName });
    console.log("Made a login for the owner (no usable password: use Forgot password).");
  } else console.log("The owner already has a login; it is reused.");

  const same = await repos.church.loadBySubDomain(ChurchHelper.suggestSubDomain(name));
  if (same && same.name === name) {
    // The church exists: make sure this person is one of its admins (how a second admin, such as the pastor, is added).
    const roles = await repos.role.loadByChurchId(same.id);
    let added = 0;
    for (const roleName of ["Domain Admins", "All Members"]) {
      const role = (roles || []).find((r: any) => r.name === roleName);
      if (!role) continue;
      const members = await repos.roleMember.loadByRoleId(role.id, same.id);
      if ((members || []).some((m: any) => m.userId === user.id)) continue;
      await repos.roleMember.save({ churchId: same.id, roleId: role.id, userId: user.id } as never);
      added++;
    }
    console.log(added ? `${name} (${same.id}) was already there; added this login to ${added} of its roles.` : `Already there: ${name} (${same.id}), and this login is already an admin. Nothing to do.`);
    return;
  }

  const subDomain = await ChurchHelper.selectSubDomain(name);
  const church = await repos.church.save({ name, city, state, country, subDomain, timeZone } as never);
  await repos.church.setEmailApproved(church.id, true);
  await new RoleHelper(church.id, user.id).init();
  const currency = CurrencyDefaults.currencyForCountry(country);
  if (currency) await repos.setting.save({ churchId: church.id, keyName: "currency", value: currency, public: true } as never);
  console.log(`Added ${name}: id ${church.id}, subdomain ${subDomain}, time zone ${timeZone}.`);
}

main()
  .then(async () => { await KyselyPool.destroyAll(); process.exit(0); })
  .catch(async (e) => { console.error("Failed:", e?.message || e); await KyselyPool.destroyAll().catch(() => {}); process.exit(1); });
