// Flock & Fund: add a pilot church while church sign-up is closed (CHURCH_SIGNUP=closed).
// Does what POST /membership/churches/add does (church, roles, email approval, currency), with OWNER_EMAIL as the
// church's first admin. An owner with no login yet gets one with an unusable password: they set their own with
// "Forgot password" on the staff site, so no password ever passes through this tool or its logs.
// Safe to run twice: it stops if a church with that name already has its subdomain.
// Run: CHURCH_NAME=... CHURCH_CITY=... CHURCH_STATE=IL OWNER_EMAIL=... OWNER_FIRST=... [OWNER_LAST=...] npx tsx tools/flockandfund-add-church.ts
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
import { CurrencyDefaults } from "../src/shared/helpers/CurrencyDefaults.js";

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
    console.log(`Already there: ${name} (${same.id}, ${same.subDomain}). Nothing to do.`);
    return;
  }

  const subDomain = await ChurchHelper.selectSubDomain(name);
  const church = await repos.church.save({ name, city, state, country, subDomain } as never);
  await repos.church.setEmailApproved(church.id, true);
  await new RoleHelper(church.id, user.id).init();
  const currency = CurrencyDefaults.currencyForCountry(country);
  if (currency) await repos.setting.save({ churchId: church.id, keyName: "currency", value: currency, public: true } as never);
  console.log(`Added ${name}: id ${church.id}, subdomain ${subDomain}.`);
}

main()
  .then(async () => { await KyselyPool.destroyAll(); process.exit(0); })
  .catch(async (e) => { console.error("Failed:", e?.message || e); await KyselyPool.destroyAll().catch(() => {}); process.exit(1); });
