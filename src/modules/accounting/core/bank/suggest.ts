// GENERATED from the accounting package (for-his-glory/accounting). Do not edit here:
// change it there, run its tests, then `node scripts/sync-to-api.mjs`.
import type { Kysely } from "kysely";
import type { AccountingDatabase } from "../db/types.js";

/**
 * "Remember what I chose last time": when a treasurer adds a bank line to the books, the next
 * line from the same payee is offered with the same category and fund. No guessing and no AI:
 * the only source is this church's own earlier choices, and a choice that was taken back is
 * forgotten. The treasurer still clicks to accept.
 */

/**
 * What stays the same in a bank's description from month to month: the words, without dates,
 * reference numbers and punctuation. "POS 1204 CITY POWER #88213" and "POS 0105 CITY POWER #90411"
 * give the same key. Empty when too little is left to trust.
 */
export function payeeKey(description: string): string {
  const words = description.toUpperCase().replace(/[^A-Z ]+/g, " ").split(/\s+/).filter((w) => w.length > 1);
  const key = words.slice(0, 4).join(" ");
  return key.length >= 4 ? key : "";
}

/**
 * A bank line that looks like a Stripe payout: money in, with Stripe named in the description
 * (banks print "STRIPE TRANSFER", "STRIPE PAYMENTS" and the like). Once Stripe is linked, such a
 * line is matched to the payout's own entry, never added to the books as new money: the gifts in
 * it are already there.
 */
export function looksLikeStripePayout(description: string, amountCents: number): boolean {
  return amountCents > 0 && /\bSTRIPE\b/i.test(description);
}

export interface PastChoice { accountId: string; fundId: string; description: string; times: number }

/** The latest category and fund chosen for each payee on this bank account, money in and money out kept apart. */
export async function pastChoices(db: Kysely<AccountingDatabase>, input: { churchId: string; bankAccountId: string }): Promise<Map<string, PastChoice>> {
  const bank = await db.selectFrom("acctBankAccounts").select("accountId").where("churchId", "=", input.churchId).where("id", "=", input.bankAccountId).executeTakeFirst();
  const out = new Map<string, PastChoice>();
  if (!bank) return out;
  const rows = await db.selectFrom("acctBankTxns as t")
    .innerJoin("acctJournalEntries as e", (j) => j.onRef("e.sourceId", "=", "t.id").on("e.sourceType", "=", "bank_line"))
    .innerJoin("acctJournalLines as l", "l.entryId", "e.id")
    .leftJoin("acctJournalEntries as r", "r.reversesEntryId", "e.id")
    .select(["t.description", "t.amountCents", "l.accountId", "l.fundId", "e.entryNumber"])
    .where("t.churchId", "=", input.churchId).where("t.bankAccountId", "=", input.bankAccountId)
    .where("e.churchId", "=", input.churchId).where("l.accountId", "!=", bank.accountId).where("r.id", "is", null)
    .orderBy("e.entryNumber").execute();
  for (const row of rows) {
    const key = choiceKey(row.description, Number(row.amountCents));
    // A payout added as income by hand is never offered again: it would count gifts twice.
    if (!key || looksLikeStripePayout(row.description, Number(row.amountCents))) continue;
    out.set(key, { accountId: row.accountId, fundId: row.fundId, description: row.description, times: (out.get(key)?.times ?? 0) + 1 });
  }
  return out;
}

export function choiceKey(description: string, amountCents: number): string {
  const key = payeeKey(description);
  return key ? `${amountCents > 0 ? "+" : "-"}${key}` : "";
}
