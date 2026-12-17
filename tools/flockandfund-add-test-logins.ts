// Flock & Fund one-off: two test logins for the demo church Grace Community Church (CHU00000001) only, so the signed-in
// parts can be tested (Luca, 2026-12-17): a staff login with admin access and an ordinary member login. Their addresses
// are on example.com, which takes no mail, so nothing reaches a real person. The passwords come from STAFF_PASSWORD and
// MEMBER_PASSWORD, which Luca types into Railway himself; this tool never prints or logs them. Running it again sets
// the passwords again (a way to change them) and adds any missing role. Each login gets its own
// person record in Grace (a Member), so the member app and the directory treat it as one of Grace's people. To remove the logins later, run it with REMOVE=1.
// Needs MEMBERSHIP_CONNECTION_STRING. Run inside Railway as a one-off service (see docs/ios-release.md, "Hosting"):
//   STAFF_PASSWORD=... MEMBER_PASSWORD=... npx tsx tools/flockandfund-add-test-logins.ts
import "reflect-metadata";
import bcrypt from "bcryptjs";
import { Environment } from "../src/shared/helpers/Environment.js";
import { KyselyPool } from "../src/shared/infrastructure/KyselyPool.js";
import { RepoManager } from "../src/shared/infrastructure/index.js";
import type { Repos } from "../src/modules/membership/repositories/index.js";
import { PersonHelper } from "../src/modules/membership/helpers/PersonHelper.js";

const CHURCH = "CHU00000001";
export const LOGINS = [
  { email: "grace-staff@example.com", firstName: "Test", lastName: "Staff", passwordVar: "STAFF_PASSWORD", roles: ["Domain Admins"] },
  { email: "grace-member@example.com", firstName: "Test", lastName: "Member", passwordVar: "MEMBER_PASSWORD", roles: [] as string[] }
];

async function main() {
  const remove = process.env.REMOVE === "1";
  await Environment.initializeDatabaseConnections({} as never);
  const repos = await RepoManager.getRepos<Repos>("membership");
  const church = await repos.church.loadById(CHURCH);
  if (!church) throw new Error("The demo church " + CHURCH + " is not on this server.");
  const roles = (await repos.role.loadByChurchId(CHURCH)) || [];

  for (const l of LOGINS) {
    const existing = await repos.user.loadByEmail(l.email);
    if (remove) {
      if (!existing) { console.log(`${l.email}: not there.`); continue; }
      for (const role of roles) {
        const members = (await repos.roleMember.loadByRoleId(role.id, CHURCH)) || [];
        for (const m of members.filter((x: any) => x.userId === existing.id)) await repos.roleMember.delete(m.id, CHURCH);
      }
      // A random password locks the login; its roles in Grace are gone, so it can open nothing.
      await repos.user.save({ ...existing, password: bcrypt.hashSync(String(Math.random()) + Date.now(), 10) } as never);
      console.log(`${l.email}: locked and removed from Grace's roles.`);
      continue;
    }

    const password = process.env[l.passwordVar] || "";
    if (password.length < 12) throw new Error(`Set ${l.passwordVar} to 12 or more characters.`);
    const hash = bcrypt.hashSync(password, 10);
    const user = existing
      ? await repos.user.save({ ...existing, password: hash } as never)
      : await repos.user.save({ email: l.email, password: hash, firstName: l.firstName, lastName: l.lastName } as never);
    let added = 0;
    for (const roleName of l.roles) {
      const role = roles.find((r: any) => r.name === roleName);
      if (!role) { console.log(`${l.email}: Grace has no "${roleName}" role; skipped.`); continue; }
      const members = (await repos.roleMember.loadByRoleId(role.id, CHURCH)) || [];
      if (members.some((m: any) => m.userId === user.id)) continue;
      await repos.roleMember.save({ churchId: CHURCH, roleId: role.id, userId: user.id } as never);
      added++;
    }
    // Its own person in Grace, marked Member, linked to the login (what joining the church in the member app does).
    const person = await PersonHelper.getPerson(CHURCH, l.email, l.firstName, l.lastName, true);
    if (person.membershipStatus !== "Member") await repos.person.updateFieldsByIds(CHURCH, [person.id], { membershipStatus: "Member" } as never);
    const link = await repos.userChurch.loadByUserId(user.id, CHURCH);
    if (!link) await repos.userChurch.save({ userId: user.id, churchId: CHURCH, personId: person.id } as never);
    else if (link.personId !== person.id) await repos.userChurch.save({ ...link, personId: person.id } as never);
    console.log(`${l.email}: ${existing ? "password set again" : "made"}, ${l.roles.length ? "roles " + l.roles.join(" + ") : "member only"} in ${church.name}${added ? ` (${added} added)` : ""}.`);
  }
}

main()
  .then(async () => { await KyselyPool.destroyAll(); process.exit(0); })
  .catch(async (e) => { console.error("Failed:", e?.message || e); await KyselyPool.destroyAll().catch(() => {}); process.exit(1); });
