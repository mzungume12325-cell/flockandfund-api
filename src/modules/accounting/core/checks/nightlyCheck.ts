// GENERATED from the accounting package (for-his-glory/accounting). Do not edit here:
// change it there, run its tests, then `node scripts/sync-to-api.mjs`.
import type { Kysely } from "kysely";
import type { AccountingDatabase } from "../db/types.js";
import { newId } from "../ids.js";
import { nowUtc } from "../dates.js";
import { verifyLedger, type ChainAnchor, type LedgerCheck } from "./verifyLedger.js";

export const LEDGER_ALERT = "ledger_check_failed";

/**
 * The nightly self-check for one church: re-adds every entry and re-walks the hash chain. If
 * anything is off, the treasurer finds an alert on Home the next morning (one at a time: a second
 * failing night doesn't stack a second alert). Month close runs the same check and refuses to close.
 */
export async function checkLedgerAndAlert(db: Kysely<AccountingDatabase>, churchId: string, opts: { anchors?: ChainAnchor[] } = {}): Promise<LedgerCheck> {
  const check = await verifyLedger(db, churchId, opts);
  if (check.ok) return check;
  const open = await db.selectFrom("acctAlerts").select("id").where("churchId", "=", churchId).where("kind", "=", LEDGER_ALERT).where("resolvedAt", "is", null).executeTakeFirst();
  if (!open) {
    const n = check.problems.length;
    const message = `Last night's check of the books found ${n === 1 ? "a problem" : `${n} problems`}: ${check.problems.slice(0, 3).join("; ")}. Nothing was changed. Please tell Flock & Fund before closing the month.`;
    await db.insertInto("acctAlerts").values({ id: newId(), churchId, kind: LEDGER_ALERT, message: message.slice(0, 1000), createdAt: nowUtc(), resolvedAt: null, resolvedBy: null }).execute();
  }
  return check;
}
