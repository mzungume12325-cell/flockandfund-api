// Flock & Fund one-off: archive a church by id, so it no longer shows in church search, on its address or in the
// apps. Nothing is deleted; set ARCHIVE=0 to bring it back. Run inside Railway with MEMBERSHIP_CONNECTION_STRING:
//   CHURCH_ID=CHU00000099 npx tsx tools/flockandfund-archive-church.ts
import { Environment } from "../src/shared/helpers/Environment.js";
import { RepoManager } from "../src/shared/infrastructure/RepoManager.js";
import type { Repos } from "../src/modules/membership/repositories/index.js";

const id = (process.env.CHURCH_ID || "").trim();
const archive = process.env.ARCHIVE !== "0";
if (!id) throw new Error("Set CHURCH_ID");

await Environment.initializeDatabaseConnections({} as never);
const repos = await RepoManager.getRepos<Repos>("membership");
const church = await repos.church.loadById(id);
if (!church) throw new Error("No church with id " + id);
church.archivedDate = archive ? new Date() : null;
await repos.church.save(church);
const after = await repos.church.loadById(id);
console.log(`${after?.name} (${id}): ${after?.archivedDate ? "archived " + new Date(after.archivedDate).toISOString() : "not archived"}`);
process.exit(0);
