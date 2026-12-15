// Flock & Fund Smart plan: replay a church's logged bank-line decisions against the prompt and model
// as they are now, and print the score. Run it before and after changing the prompt, the checks or
// SMART_MODEL; ship the change only if the score holds. It reads; it writes nothing; it prints counts only.
//
//   npx tsx --env-file=.env tools/smart-replay.ts CHU00000001 [--days=90]
//
// With SMART_PRETEND_READER=1 (ENVIRONMENT dev or test only) it uses the pretend model and costs nothing.
// Otherwise it needs ANTHROPIC_API_KEY and makes one request per 40 payees.
import { DatabaseUrlParser } from "../src/shared/helpers/DatabaseUrlParser.js";
import { createAccountingDb } from "../src/modules/accounting/core/db/connect.js";
import { churchToday } from "../src/modules/accounting/core/close/monthClose.js";
import { DEFAULT_SMART_MODEL } from "../src/modules/accounting/SmartRead.js";
import { replay, replayReport } from "../src/modules/accounting/SmartReplay.js";

async function main() {
  const args = process.argv.slice(2);
  const churches = args.filter((a) => !a.startsWith("--"));
  const days = Number(args.find((a) => a.startsWith("--days="))?.slice(7)) || 90;
  if (!churches.length) throw new Error("Name at least one church id, e.g. npx tsx --env-file=.env tools/smart-replay.ts CHU00000001");
  if (!process.env.ACCOUNTING_CONNECTION_STRING) throw new Error("ACCOUNTING_CONNECTION_STRING is not set.");
  const pretend = process.env.SMART_PRETEND_READER === "1" && ["dev", "test"].includes((process.env.ENVIRONMENT || "").toLowerCase());
  if (!pretend && !process.env.ANTHROPIC_API_KEY) throw new Error("No ANTHROPIC_API_KEY. Set it, or SMART_PRETEND_READER=1 on a dev machine to use the pretend model.");
  const cfg = DatabaseUrlParser.parseConnectionString(process.env.ACCOUNTING_CONNECTION_STRING);
  const db = createAccountingDb({ host: cfg.host, port: cfg.port || 3306, database: cfg.database, user: cfg.user, password: cfg.password, connectionLimit: 2 });
  try {
    for (const churchId of churches) {
      const settings = await db.selectFrom("acctSettings").select("timeZone").where("churchId", "=", churchId).executeTakeFirst();
      if (!settings) { console.log(`Church ${churchId}: no accounting set up.`); continue; }
      const result = await replay(db, { churchId, today: churchToday(settings.timeZone), days, pretend, apiKey: process.env.ANTHROPIC_API_KEY, model: process.env.SMART_MODEL || DEFAULT_SMART_MODEL });
      console.log(replayReport(result));
    }
  } finally {
    await db.destroy();
  }
}

main().catch((e) => { console.error(e instanceof Error ? e.message : "replay failed"); process.exit(1); });
