// GENERATED from the accounting package (for-his-glory/accounting). Do not edit here:
// change it there, run its tests, then `node scripts/sync-to-api.mjs`.
import type { Kysely } from "kysely";
import type { AccountingDatabase } from "../db/types.js";
import { LedgerError } from "../errors.js";
import { newId } from "../ids.js";
import { DEFAULT_CHART } from "./defaultChart.js";
import { JOURNAL_COUNTER } from "../posting/PostingService.js";
import { insertDefaultMethods } from "./paymentMethods.js";

export interface SetupChurchInput {
  churchId: string;
  currency?: string;
  timeZone?: string;
  fiscalYearStartMonth?: number;
}

/** Turns accounting on for a church: settings, the journal counter, the default chart and a General fund. */
export async function setupChurch(db: Kysely<AccountingDatabase>, input: SetupChurchInput) {
  const fiscal = input.fiscalYearStartMonth ?? 1;
  if (!Number.isInteger(fiscal) || fiscal < 1 || fiscal > 12) throw new LedgerError("BAD_INPUT", "fiscalYearStartMonth must be 1-12");
  const currency = (input.currency ?? "USD").toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) throw new LedgerError("BAD_INPUT", "currency must be a 3-letter code");
  const timeZone = input.timeZone ?? "America/Chicago";
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
  } catch {
    throw new LedgerError("BAD_INPUT", `unknown time zone ${timeZone}`);
  }

  return db.transaction().execute(async (trx) => {
    const exists = await trx.selectFrom("acctSettings").select("churchId").where("churchId", "=", input.churchId).executeTakeFirst();
    if (exists) throw new LedgerError("ALREADY_SET_UP", `church ${input.churchId} already has accounting set up`);

    const generalFundId = newId();
    await trx.insertInto("acctFunds").values({
      id: generalFundId, churchId: input.churchId, givingFundId: null, name: "General",
      restriction: "without_donor", restrictionNote: null, releaseDate: null, boardDesignated: 0, active: 1,
    }).execute();
    await trx.insertInto("acctSettings").values({
      churchId: input.churchId, currency, timeZone, fiscalYearStartMonth: fiscal, generalFundId, lockedThroughDate: null, cutoverDate: null,
    }).execute();
    await trx.insertInto("acctCounters").values({ churchId: input.churchId, name: JOURNAL_COUNTER, value: 0 }).execute();
    await trx.insertInto("acctAccounts").values(DEFAULT_CHART.map((a, i) => ({
      id: newId(), churchId: input.churchId, code: a.code, name: a.name, type: a.type,
      systemRole: a.systemRole ?? null, active: 1, sort: (i + 1) * 10,
    }))).execute();
    await insertDefaultMethods(trx, input.churchId);
    return { generalFundId };
  });
}
