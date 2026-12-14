// GENERATED from the accounting package (for-his-glory/accounting). Do not edit here:
// change it there, run its tests, then `node scripts/sync-to-api.mjs`.
import type { Kysely } from "kysely";
import type { AccountingDatabase } from "../db/types.js";
import { newId } from "../ids.js";
import { fail, ID, lockChurch, text } from "./common.js";

// Who money is paid to: vendors, missionaries, staff. Tax ids for 1099s are left out on
// purpose until they can be stored encrypted.

export interface PayeeInput {
  name: string;
  email?: string | null;
  address?: string | null;
  is1099?: boolean;
  notes?: string | null;
}

function fields(p: PayeeInput) {
  const email = text(p.email, 255, "email");
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) fail("BAD_INPUT", "that email address doesn't look right");
  return {
    name: text(p.name, 200, "name", true)!, email, address: text(p.address, 500, "address"),
    is1099: p.is1099 ? 1 : 0, notes: text(p.notes, 1000, "notes"),
  };
}

export async function createPayee(db: Kysely<AccountingDatabase>, churchId: string, p: PayeeInput): Promise<string> {
  if (!ID.test(churchId)) fail("BAD_ID", "churchId must be an 11-character id");
  const settings = await db.selectFrom("acctSettings").select("churchId").where("churchId", "=", churchId).executeTakeFirst();
  if (!settings) fail("CHURCH_NOT_SET_UP", "church has no accounting set up");
  const id = newId();
  await db.insertInto("acctPayees").values({ id, churchId, ...fields(p), active: 1 }).execute();
  return id;
}

// A payee's name is part of the record of every payment made to them: reports and the
// public open-books page show it. Once a payee has been paid, the name is locked, so past
// checks (including ones in closed months) can never appear to have gone to someone else.
// Email, address, notes and active can still change. To fix a real name change, retire the
// payee and add a new one. The check runs under the church lock, the same lock a payment
// takes, so a rename and a first payment cannot slip past each other.
export async function updatePayee(db: Kysely<AccountingDatabase>, churchId: string, payeeId: string, p: PayeeInput & { active?: boolean }) {
  const next = fields(p);
  await db.transaction().execute(async (trx) => {
    await lockChurch(trx, churchId);
    const existing = await trx.selectFrom("acctPayees").select(["id", "name"]).where("churchId", "=", churchId).where("id", "=", payeeId).executeTakeFirst();
    if (!existing) fail("UNKNOWN_PAYEE", "payee is not one of this church's payees");
    if (existing.name !== next.name) {
      const paid = await trx.selectFrom("acctJournalLines").select("id").where("churchId", "=", churchId).where("payeeId", "=", payeeId).limit(1).executeTakeFirst()
        ?? await trx.selectFrom("acctMoneyOut").select("id").where("churchId", "=", churchId).where("payeeId", "=", payeeId).limit(1).executeTakeFirst();
      if (paid) fail("PAYEE_NAME_LOCKED", "this payee has payments on the books, so the name can't change; retire it and add a new payee instead");
    }
    await trx.updateTable("acctPayees").set({ ...next, ...(p.active === undefined ? {} : { active: p.active ? 1 : 0 }) })
      .where("churchId", "=", churchId).where("id", "=", payeeId).execute();
  });
}
