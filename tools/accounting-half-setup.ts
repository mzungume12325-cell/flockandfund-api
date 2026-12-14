// Test helper for the staff app's end-to-end check: leaves one church in the state a dropped
// connection leaves it during setup (settings, chart and General fund, but no bank account).
// Local databases only.
//
//   npx tsx tools/accounting-half-setup.ts <churchId>
import { createAccountingDb } from "../src/modules/accounting/core/db/connect.js";
import { setupChurch } from "../src/modules/accounting/core/setup/setupChurch.js";

const churchId = process.argv[2];
if (!churchId) throw new Error("usage: accounting-half-setup.ts <churchId>");
const db = createAccountingDb({ host: "127.0.0.1", database: "accounting", user: "root", password: process.env.LOCAL_DB_PASSWORD || "password" });
try {
  await setupChurch(db, { churchId });
  console.log(`half set up: ${churchId}`);
} finally {
  await db.destroy();
}
