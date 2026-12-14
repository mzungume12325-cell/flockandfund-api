// GENERATED from the accounting package (for-his-glory/accounting). Do not edit here:
// change it there, run its tests, then `node scripts/sync-to-api.mjs`.
import type { Kysely } from "kysely";
import type { AccountType, AccountingDatabase, Restriction } from "../db/types.js";
import { LedgerError } from "../errors.js";
import { newId } from "../ids.js";
import { isIsoDate } from "../dates.js";

// Funds and accounts the treasurer sets up. The database also guards the important rules
// (a used fund keeps its restriction, a used account keeps its type, neither is ever deleted);
// these functions check them first so the treasurer gets a plain message.

const ID = /^[A-Za-z0-9_-]{11}$/;

function text(value: string | null | undefined, max: number, field: string, required = false): string | null {
  const v = value === undefined || value === null ? "" : String(value).trim();
  if (!v) {
    if (required) throw new LedgerError("BAD_INPUT", `${field} is required`);
    return null;
  }
  if (!v.isWellFormed() || v.length > max) throw new LedgerError("BAD_INPUT", `${field} must be valid text up to ${max} characters`);
  return v;
}

async function fundHasLines(db: Kysely<AccountingDatabase>, fundId: string) {
  return !!(await db.selectFrom("acctJournalLines").select("id").where("fundId", "=", fundId).limit(1).executeTakeFirst());
}

/** What a fund holds: its lines on bank, cash, card and other asset and liability accounts. */
async function fundHolds(db: Kysely<AccountingDatabase>, fundId: string): Promise<number> {
  const row = await db.selectFrom("acctJournalLines as l").innerJoin("acctAccounts as a", "a.id", "l.accountId")
    .select((eb) => eb.fn.sum<string>("l.amountCents").as("s")).where("l.fundId", "=", fundId).where("a.type", "in", ["asset", "liability"]).executeTakeFirst();
  return Number(row?.s ?? 0);
}

function checkFundRules(f: { restriction: Restriction; boardDesignated: boolean; releaseDate: string | null }) {
  if (f.boardDesignated && f.restriction !== "without_donor") {
    throw new LedgerError("BAD_FUND", "a board-designated fund holds the church's own money, so it is 'without donor restriction'");
  }
  if (f.releaseDate && f.restriction !== "with_donor") throw new LedgerError("BAD_FUND", "only a donor-restricted fund can have a release date");
  if (f.releaseDate && !isIsoDate(f.releaseDate)) throw new LedgerError("BAD_DATE", "releaseDate must be YYYY-MM-DD");
}

export interface CreateFundInput {
  churchId: string;
  name: string;
  restriction: Restriction;
  restrictionNote?: string | null;
  releaseDate?: string | null;
  boardDesignated?: boolean;
  /** The B1 giving fund donors see, if any. Funds like a board reserve have none. */
  givingFundId?: string | null;
}

export async function createFund(db: Kysely<AccountingDatabase>, input: CreateFundInput): Promise<string> {
  if (!ID.test(input.churchId)) throw new LedgerError("BAD_ID", "churchId must be an 11-character id");
  if (input.restriction !== "without_donor" && input.restriction !== "with_donor") throw new LedgerError("BAD_FUND", "restriction must be without_donor or with_donor");
  if (input.givingFundId != null && !ID.test(input.givingFundId)) throw new LedgerError("BAD_ID", "givingFundId must be an 11-character id");
  const releaseDate = input.releaseDate ?? null;
  checkFundRules({ restriction: input.restriction, boardDesignated: !!input.boardDesignated, releaseDate });
  const settings = await db.selectFrom("acctSettings").select("churchId").where("churchId", "=", input.churchId).executeTakeFirst();
  if (!settings) throw new LedgerError("CHURCH_NOT_SET_UP", "church has no accounting set up");
  if (input.givingFundId) {
    const taken = await db.selectFrom("acctFunds").select("name").where("churchId", "=", input.churchId).where("givingFundId", "=", input.givingFundId).executeTakeFirst();
    if (taken) throw new LedgerError("ALREADY_LINKED", `that giving fund is already linked to ${taken.name}`);
  }
  const id = newId();
  await db.insertInto("acctFunds").values({
    id, churchId: input.churchId, givingFundId: input.givingFundId ?? null, name: text(input.name, 100, "name", true)!,
    restriction: input.restriction, restrictionNote: text(input.restrictionNote, 500, "restrictionNote"),
    releaseDate, boardDesignated: input.boardDesignated ? 1 : 0, active: 1,
  }).execute();
  return id;
}

/**
 * Say which B1 giving fund (the one donors pick) feeds an accounting fund, or none (null).
 * setupChurch makes the General fund with no link, so this is how the church's main giving fund
 * is tied to it. A giving fund feeds one accounting fund only. Changing a link moves nothing by
 * itself: the gift poster re-reads the gifts on its next sweep and reposts the ones it affects.
 */
export async function linkGivingFund(db: Kysely<AccountingDatabase>, input: { churchId: string; fundId: string; givingFundId: string | null }): Promise<void> {
  if (!ID.test(input.fundId)) throw new LedgerError("BAD_ID", "fundId must be an 11-character id");
  if (input.givingFundId !== null && !ID.test(input.givingFundId)) throw new LedgerError("BAD_ID", "givingFundId must be an 11-character id");
  await db.transaction().execute(async (trx) => {
    // One at a time per church, so two requests can't link the same giving fund to two funds.
    const settings = await trx.selectFrom("acctSettings").select("churchId").where("churchId", "=", input.churchId).forUpdate().executeTakeFirst();
    if (!settings) throw new LedgerError("CHURCH_NOT_SET_UP", "church has no accounting set up");
    const fund = await trx.selectFrom("acctFunds").select(["id", "givingFundId"]).where("churchId", "=", input.churchId).where("id", "=", input.fundId).executeTakeFirst();
    if (!fund) throw new LedgerError("UNKNOWN_FUND", "fund is not one of this church's funds");
    if (fund.givingFundId === input.givingFundId) return;
    if (input.givingFundId) {
      const taken = await trx.selectFrom("acctFunds").select("name").where("churchId", "=", input.churchId).where("givingFundId", "=", input.givingFundId).executeTakeFirst();
      if (taken) throw new LedgerError("ALREADY_LINKED", `that giving fund is already linked to ${taken.name}`);
    }
    await trx.updateTable("acctFunds").set({ givingFundId: input.givingFundId }).where("churchId", "=", input.churchId).where("id", "=", input.fundId).execute();
  });
}

export interface UpdateFundInput {
  churchId: string;
  fundId: string;
  name?: string;
  restriction?: Restriction;
  restrictionNote?: string | null;
  releaseDate?: string | null;
  boardDesignated?: boolean;
  active?: boolean;
}

export async function updateFund(db: Kysely<AccountingDatabase>, input: UpdateFundInput): Promise<void> {
  const fund = await db.selectFrom("acctFunds").selectAll().where("churchId", "=", input.churchId).where("id", "=", input.fundId).executeTakeFirst();
  if (!fund) throw new LedgerError("UNKNOWN_FUND", "fund is not one of this church's funds");
  const next = {
    restriction: input.restriction ?? fund.restriction,
    boardDesignated: input.boardDesignated ?? !!Number(fund.boardDesignated),
    releaseDate: input.releaseDate !== undefined ? input.releaseDate : fund.releaseDate,
  };
  checkFundRules(next);
  if (next.restriction !== fund.restriction && await fundHasLines(db, fund.id)) {
    throw new LedgerError("RESTRICTION_FROZEN", `${fund.name} already has activity, so its restriction can't change. Make a new fund and transfer the money with a release or transfer entry.`);
  }
  const settings = await db.selectFrom("acctSettings").select("generalFundId").where("churchId", "=", input.churchId).executeTakeFirst();
  if (settings?.generalFundId === fund.id) {
    if (input.active === false) throw new LedgerError("GENERAL_FUND", "the General fund can't be deactivated");
    if (next.restriction !== "without_donor" || next.boardDesignated) {
      throw new LedgerError("GENERAL_FUND", "the General fund is the church's unrestricted money; it can't be donor-restricted or board-designated");
    }
  }
  if (input.active === false && Number(fund.active) && await fundHolds(db, fund.id) !== 0) {
    throw new LedgerError("FUND_HAS_MONEY", `${fund.name} still holds money. Move or spend it first, then stop using the fund.`);
  }
  await db.updateTable("acctFunds").set({
    name: input.name !== undefined ? text(input.name, 100, "name", true)! : fund.name,
    restriction: next.restriction,
    restrictionNote: input.restrictionNote !== undefined ? text(input.restrictionNote, 500, "restrictionNote") : fund.restrictionNote,
    releaseDate: next.releaseDate,
    boardDesignated: next.boardDesignated ? 1 : 0,
    active: input.active === undefined ? fund.active : input.active ? 1 : 0,
  }).where("id", "=", fund.id).execute();
}

function accountCode(raw: string): string {
  const code = text(raw, 20, "code", true)!;
  if (!/^[A-Za-z0-9.-]+$/.test(code)) throw new LedgerError("BAD_INPUT", "account codes use letters, digits, dots and dashes");
  return code;
}

export async function createAccount(db: Kysely<AccountingDatabase>, input: { churchId: string; code: string; name: string; type: AccountType }): Promise<string> {
  const code = accountCode(input.code);
  if (!["asset", "liability", "net_assets", "income", "expense"].includes(input.type)) throw new LedgerError("BAD_INPUT", "unknown account type");
  const settings = await db.selectFrom("acctSettings").select("churchId").where("churchId", "=", input.churchId).executeTakeFirst();
  if (!settings) throw new LedgerError("CHURCH_NOT_SET_UP", "church has no accounting set up");
  const dup = await db.selectFrom("acctAccounts").select("name").where("churchId", "=", input.churchId).where("code", "=", code).executeTakeFirst();
  if (dup) throw new LedgerError("DUPLICATE_CODE", `code ${code} is already used by ${dup.name}`);
  const last = await db.selectFrom("acctAccounts").select((eb) => eb.fn.max("sort").as("m")).where("churchId", "=", input.churchId).executeTakeFirst();
  const id = newId();
  await db.insertInto("acctAccounts").values({
    id, churchId: input.churchId, code, name: text(input.name, 100, "name", true)!, type: input.type,
    systemRole: null, active: 1, sort: Number(last?.m ?? 0) + 10,
  }).execute();
  return id;
}

export async function updateAccount(db: Kysely<AccountingDatabase>, input: { churchId: string; accountId: string; code?: string; name?: string; active?: boolean }): Promise<void> {
  const account = await db.selectFrom("acctAccounts").selectAll().where("churchId", "=", input.churchId).where("id", "=", input.accountId).executeTakeFirst();
  if (!account) throw new LedgerError("UNKNOWN_ACCOUNT", "account is not one of this church's accounts");
  if (input.active === false && account.systemRole) {
    throw new LedgerError("SYSTEM_ACCOUNT", `${account.name} is used by automatic posting and can't be deactivated; rename it instead`);
  }
  let code = account.code;
  if (input.code !== undefined) {
    code = accountCode(input.code);
    const dup = await db.selectFrom("acctAccounts").select("name").where("churchId", "=", input.churchId).where("code", "=", code).where("id", "<>", account.id).executeTakeFirst();
    if (dup) throw new LedgerError("DUPLICATE_CODE", `code ${code} is already used by ${dup.name}`);
  }
  await db.updateTable("acctAccounts").set({
    code,
    name: input.name !== undefined ? text(input.name, 100, "name", true)! : account.name,
    active: input.active === undefined ? account.active : input.active ? 1 : 0,
  }).where("id", "=", account.id).execute();
}
