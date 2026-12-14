// GENERATED from the accounting package (for-his-glory/accounting). Do not edit here:
// change it there, run its tests, then `node scripts/sync-to-api.mjs`.
import type { Kysely } from "kysely";
import type { AccountingDatabase } from "../db/types.js";
import { LedgerError } from "../errors.js";
import { addDays } from "../dates.js";
import { statementOfActivities } from "./statements.js";
import { lineDetail } from "./statements.js";

// The public "Open books" page (Figma: Website (landing) > Transparency, 8:2): where every dollar
// of our platform fee went in a month. The platform keeps its own books in this same system as one
// more "church" (docs/fund-accounting-data-model.md); this is a report on that ledger, so every
// number on the page ties to it, and the CSV lists every ledger line behind them.
//
//   Fees collected      = income in the month (the platform's only income is fees)
//   Given to missionaries = expenses on the missions accounts (default: the Missions account, 5200)
//   Our costs           = every other expense
//   Held over           = what's left (fees - costs - given): kept for next month's costs, or
//                         negative when we gave out more than came in (from earlier months).
//
// Only a closed month is published (closed books can't change underneath a published page);
// `draft: true` builds one anyway, marked as a draft on the page.

export interface TransparencyLine { accountId: string; name: string; cents: number }
export interface MissionsGift { date: string; payee: string | null; memo: string | null; cents: number }

export interface TransparencyReport {
  year: number;
  month: number;
  from: string;
  to: string;
  currency: string;
  draft: boolean;
  feesCents: number;
  costsCents: number;
  givenCents: number;
  heldOverCents: number;
  costs: TransparencyLine[];
  gifts: MissionsGift[];
  /** Whole percent of each fee dollar given to missionaries (0 when no fees). */
  givenPercent: number;
}

export async function transparencyReport(db: Kysely<AccountingDatabase>, input: {
  churchId: string; year: number; month: number; missionsAccountIds?: string[]; draft?: boolean;
}): Promise<TransparencyReport> {
  if (!Number.isInteger(input.year) || input.year < 2000 || input.year > 2200 || !Number.isInteger(input.month) || input.month < 1 || input.month > 12) {
    throw new LedgerError("BAD_INPUT", "year and month must be a real calendar month");
  }
  const from = `${input.year}-${String(input.month).padStart(2, "0")}-01`;
  const to = addDays(input.month === 12 ? `${input.year + 1}-01-01` : `${input.year}-${String(input.month + 1).padStart(2, "0")}-01`, -1);
  const settings = await db.selectFrom("acctSettings").select(["lockedThroughDate"]).where("churchId", "=", input.churchId).executeTakeFirst();
  if (!settings) throw new LedgerError("CHURCH_NOT_SET_UP", `church ${input.churchId} has no accounting set up`);
  const closed = !!settings.lockedThroughDate && settings.lockedThroughDate >= to;
  if (!closed && !input.draft) throw new LedgerError("NOT_CLOSED", `close the books through ${to} before publishing this month`);

  let missions = input.missionsAccountIds;
  if (!missions) {
    const m = await db.selectFrom("acctAccounts").select("id").where("churchId", "=", input.churchId).where("code", "=", "5200").where("type", "=", "expense").executeTakeFirst();
    missions = m ? [m.id] : [];
  }
  const missionSet = new Set(missions);

  const soa = await statementOfActivities(db, { churchId: input.churchId, from, to });
  const feesCents = soa.totalRevenue.totalCents;
  const costs = soa.expenses.filter((e) => !missionSet.has(e.accountId)).map((e) => ({ accountId: e.accountId, name: e.name, cents: e.totalCents }));
  const costsCents = costs.reduce((s, c) => s + c.cents, 0);
  const givenCents = soa.expenses.filter((e) => missionSet.has(e.accountId)).reduce((s, e) => s + e.totalCents, 0);

  const gifts: MissionsGift[] = [];
  if (missions.length) {
    const payees = new Map((await db.selectFrom("acctPayees").select(["id", "name"]).where("churchId", "=", input.churchId).execute()).map((p) => [p.id, p.name]));
    for (let offset = 0; ; offset += 1000) {
      const page = await lineDetail(db, { churchId: input.churchId, from, to, accountIds: missions, limit: 1000, offset });
      for (const l of page.lines) gifts.push({ date: l.entryDate, payee: l.payeeId ? payees.get(l.payeeId) ?? null : null, memo: l.memo ?? l.entryMemo ?? null, cents: l.amountCents });
      if (offset + page.lines.length >= page.count) break;
    }
  }

  return {
    year: input.year, month: input.month, from, to, currency: soa.currency, draft: !closed,
    feesCents, costsCents, givenCents, heldOverCents: feesCents - costsCents - givenCents, costs, gifts,
    givenPercent: feesCents > 0 ? Math.round((givenCents / feesCents) * 100) : 0,
  };
}

/** Every ledger line of the month, as CSV (the page's download). Debit-positive amounts in dollars. */
export async function transparencyCsv(db: Kysely<AccountingDatabase>, input: { churchId: string; from: string; to: string }): Promise<string> {
  const cell = (v: string | number | null) => {
    const s = v == null ? "" : String(v);
    // Quote everything that needs it, and stop a spreadsheet reading a cell as a formula.
    const safe = /^[=+\-@\t\r]/.test(s) && !/^-?\d/.test(s) ? `'${s}` : s;
    return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
  };
  const rows = [["date", "entry", "entry memo", "account code", "account", "fund", "amount", "line memo"].join(",")];
  for (let offset = 0; ; offset += 1000) {
    const page = await lineDetail(db, { churchId: input.churchId, from: input.from, to: input.to, limit: 1000, offset });
    for (const l of page.lines) {
      rows.push([l.entryDate, l.entryNumber, l.entryMemo, l.accountCode, l.accountName, l.fundName, (l.amountCents / 100).toFixed(2), l.memo].map(cell).join(","));
    }
    if (offset + page.lines.length >= page.count) break;
  }
  return rows.join("\r\n") + "\r\n";
}
