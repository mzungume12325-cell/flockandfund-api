// GENERATED from the accounting package (for-his-glory/accounting). Do not edit here:
// change it there, run its tests, then `node scripts/sync-to-api.mjs`.
import type { Kysely, Transaction } from "kysely";
import type { AccountingDatabase, SystemRole } from "../db/types.js";
import { LedgerError } from "../errors.js";

// B1 stores a gift's method as free text: "Cash", "Check", "Credit Card", "Card", "ACH Debit",
// "PAD", and whatever a CSV import or another gateway wrote. This map says which account each
// lands in. A method nobody mapped lands in "Gifts needing attention", so the money still posts
// and the treasurer sees it on the home screen.

/** Methods every church starts with, by the system role of the account they land in. */
export const DEFAULT_METHODS: Record<string, SystemRole> = {
  cash: "undeposited_funds",
  check: "undeposited_funds",
  cheque: "undeposited_funds",
  "credit card": "stripe_balance",
  card: "stripe_balance",
  "ach debit": "stripe_balance",
  ach: "stripe_balance",
  pad: "stripe_balance",
};

export function methodKey(method: string | null | undefined): string {
  return String(method ?? "").trim().toLowerCase().replace(/\s+/g, " ").slice(0, 50);
}

export async function insertDefaultMethods(trx: Transaction<AccountingDatabase>, churchId: string) {
  const accounts = await trx.selectFrom("acctAccounts").select(["id", "systemRole"]).where("churchId", "=", churchId).execute();
  const byRole = new Map(accounts.filter((a) => a.systemRole).map((a) => [a.systemRole, a.id]));
  const rows = Object.entries(DEFAULT_METHODS).map(([key, role]) => ({ churchId, methodKey: key, accountId: byRole.get(role)! }));
  await trx.insertInto("acctPaymentMethodAccounts").values(rows).execute();
}

/** Point a method at an asset account (e.g. "PayPal" at a PayPal balance account). */
export async function setPaymentMethodAccount(db: Kysely<AccountingDatabase>, input: { churchId: string; method: string; accountId: string }) {
  const key = methodKey(input.method);
  if (!key) throw new LedgerError("BAD_INPUT", "method is required");
  const account = await db.selectFrom("acctAccounts").select(["type", "active", "systemRole"])
    .where("churchId", "=", input.churchId).where("id", "=", input.accountId).executeTakeFirst();
  if (!account) throw new LedgerError("UNKNOWN_ACCOUNT", "account is not one of this church's accounts");
  if (account.type !== "asset" || !Number(account.active)) throw new LedgerError("BAD_ACCOUNT", "gifts must land in an active asset account (cash, bank, Stripe or undeposited funds)");
  if (account.systemRole === "gifts_needing_attention" || account.systemRole === "stripe_unassigned") {
    throw new LedgerError("BAD_ACCOUNT", "holding accounts can't be a method's home; remove the mapping instead");
  }
  await db.insertInto("acctPaymentMethodAccounts").values({ churchId: input.churchId, methodKey: key, accountId: input.accountId })
    .onDuplicateKeyUpdate({ accountId: input.accountId }).execute();
}

export async function removePaymentMethod(db: Kysely<AccountingDatabase>, input: { churchId: string; method: string }) {
  await db.deleteFrom("acctPaymentMethodAccounts").where("churchId", "=", input.churchId).where("methodKey", "=", methodKey(input.method)).execute();
}

/** Where a gift with this method lands. `mapped: false` means it went to "Gifts needing attention". */
export async function resolvePaymentMethodAccount(db: Kysely<AccountingDatabase>, churchId: string, method: string | null | undefined) {
  const key = methodKey(method);
  const row = key
    ? await db.selectFrom("acctPaymentMethodAccounts as m").innerJoin("acctAccounts as a", "a.id", "m.accountId")
      .select(["m.accountId", "a.active"]).where("m.churchId", "=", churchId).where("a.churchId", "=", churchId).where("m.methodKey", "=", key).executeTakeFirst()
    : undefined;
  if (row && Number(row.active)) return { accountId: row.accountId, mapped: true };
  const holding = await db.selectFrom("acctAccounts").select("id")
    .where("churchId", "=", churchId).where("systemRole", "=", "gifts_needing_attention").executeTakeFirst();
  if (!holding) throw new LedgerError("CHURCH_NOT_SET_UP", "church has no 'Gifts needing attention' account");
  return { accountId: holding.id, mapped: false };
}
