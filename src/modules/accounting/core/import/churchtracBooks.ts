// GENERATED from the accounting package (for-his-glory/accounting). Do not edit here:
// change it there, run its tests, then `node scripts/sync-to-api.mjs`.
import type { Kysely, Transaction } from "kysely";
import type { AccountingDatabase, AcctAccountsTable, AcctFundsTable } from "../db/types.js";
import { newId } from "../ids.js";
import { postEntryInTransaction, reverseEntryInTransaction, type LineInput } from "../posting/PostingService.js";
import { dollars, fail, ID, lockChurch, text } from "../money/common.js";
import { postOpeningBalances, type CutoverItem, type OpeningBalance } from "../opening/openingBalances.js";
import { NO_FUND, norm, readBooksCsv, type BooksCsvMapping, type BooksFile, type BooksTxn } from "./churchtracCsv.js";

// Bringing a church's ChurchTrac books into the ledger, for the parallel run
// (docs/churchtrac-export-research.md).
//
// ChurchTrac is single-entry: each transaction says which account the money went in or out of,
// and which category and fund it was for. Here each one becomes one balanced entry through the
// posting service (never written to the journal directly):
//   deposit   Dr the account / Cr the income category, per fund
//   expense   Dr the expense category / Cr the account, per fund
//   transfer  Dr one account / Cr the other, in the same fund
//   between funds   through "Transfers between funds" on both sides, exactly like Move money;
//             restricted money going to General is a release, through "Released from restriction".
//
// Everything before the church's start day is already in the opening balances, so those rows are
// left out. Each entry is sourceType "import" with sourceId "churchtrac:<import id>:<row>", so a
// whole import can be found and undone. Its idempotency key is the row's fingerprint plus a
// generation that goes up only when an earlier import of it was undone: the same file twice adds
// nothing, and an undone import can be brought in again.

export interface BooksMapping {
  /** ChurchTrac account name -> our bank, cash, card or loan account. */
  accounts: Record<string, string>;
  /** ChurchTrac category name -> our income or expense account (or a liability, e.g. payroll withholding). */
  categories: Record<string, string>;
  /** ChurchTrac fund name (or "(no fund)") -> our fund. */
  funds: Record<string, string>;
  /** When the file has no fund column: each category's default fund. */
  categoryFunds?: Record<string, string>;
}

export type RowStatus = "ready" | "already_imported" | "before_start" | "problem" | "skipped";

export interface PlannedRow {
  /** Stable for this row in this file; pass it in skipKeys to leave the row out. */
  key: string;
  lines: number[];
  date: string;
  description: string;
  kindLabel: string;
  /** The money that moved, positive. */
  amountCents: number;
  status: RowStatus;
  reason: string | null;
  memo: string;
  entryLines: LineInput[];
  /** The entry this row became, when already imported. */
  entryNumber: number | null;
}

export interface BooksPlan {
  rows: PlannedRow[];
  counts: Record<RowStatus, number>;
  firstDate: string | null;
  lastDate: string | null;
  cutoverDate: string | null;
  lockedThroughDate: string | null;
  /** Gifts from the giving side already on the books in the file's dates: ChurchTrac deposits of the same gifts would count them twice. */
  giftEntriesInRange: number;
  unmapped: { accounts: string[]; categories: string[]; funds: string[] };
}

type Trx = Transaction<AccountingDatabase>;
type Db = Kysely<AccountingDatabase> | Trx;

const IMPORT_PREFIX = "churchtrac:";
const KEY_PREFIX = "churchtrac:";
/** Only bank, cash, card and loan accounts can be a ChurchTrac account. */
const isMoneyAccount = (a: AcctAccountsTable) => (a.type === "asset" || a.type === "liability") && !a.systemRole;
const isCategoryAccount = (a: AcctAccountsTable) => a.type === "income" || a.type === "expense" || (a.type === "liability" && !a.systemRole);

const lookup = (m: Record<string, string> | undefined, name: string): string | undefined => {
  if (!m) return undefined;
  if (Object.prototype.hasOwnProperty.call(m, name)) return m[name];
  const n = norm(name);
  for (const [k, v] of Object.entries(m)) if (norm(k) === n) return v;
  return undefined;
};

const KIND_LABEL: Record<string, string> = { in: "Money in", out: "Money out", account_transfer: "Moved between accounts", fund_transfer: "Moved between funds" };

/** Two rows that are the two sides of one transfer: same day, opposite amounts. */
export function pairTransfers(txns: BooksTxn[]): BooksTxn[][] {
  const groups: BooksTxn[][] = [];
  const used = new Set<number>();
  txns.forEach((t, i) => {
    if (used.has(i)) return;
    used.add(i);
    if (t.kind !== "account_transfer" && t.kind !== "fund_transfer") { groups.push([t]); return; }
    if (t.totalCents === 0) { groups.push([t]); return; }
    // The nearest unpaired row after it, the same day, the same kind, the opposite amount.
    for (let j = i + 1; j < txns.length; j++) {
      const o = txns[j];
      if (used.has(j) || o.date !== t.date || o.kind !== t.kind || o.totalCents !== -t.totalCents) continue;
      if (t.kind === "account_transfer" && norm(o.account) === norm(t.account)) continue;
      used.add(j);
      groups.push([t, o]);
      return;
    }
    groups.push([t]);
  });
  return groups;
}

interface Ctx {
  churchId: string;
  generalFundId: string;
  cutoverDate: string | null;
  lockedThroughDate: string | null;
  accounts: Map<string, AcctAccountsTable>;
  funds: Map<string, AcctFundsTable>;
  fundTransfersId: string;
  releasesId: string;
}

async function loadCtx(db: Db, churchId: string): Promise<Ctx> {
  if (!ID.test(churchId)) fail("BAD_ID", "churchId must be an 11-character id");
  const s = await db.selectFrom("acctSettings").selectAll().where("churchId", "=", churchId).executeTakeFirst();
  if (!s?.generalFundId) fail("CHURCH_NOT_SET_UP", "accounting isn't switched on for this church yet");
  const accounts = await db.selectFrom("acctAccounts").selectAll().where("churchId", "=", churchId).execute();
  const funds = await db.selectFrom("acctFunds").selectAll().where("churchId", "=", churchId).execute();
  const role = (r: string) => accounts.find((a) => a.systemRole === r)?.id ?? fail("CHURCH_NOT_SET_UP", `church has no ${r} account`);
  return {
    churchId, generalFundId: s.generalFundId, cutoverDate: s.cutoverDate, lockedThroughDate: s.lockedThroughDate,
    accounts: new Map(accounts.map((a) => [a.id, a])), funds: new Map(funds.map((f) => [f.id, f])),
    fundTransfersId: role("fund_transfers"), releasesId: role("restriction_releases"),
  };
}

function checkMapping(m: BooksMapping) {
  if (!m || typeof m !== "object") fail("BAD_MAPPING", "say which of our accounts and funds each ChurchTrac name goes to");
  for (const part of ["accounts", "categories", "funds"] as const) {
    if (!m[part] || typeof m[part] !== "object") fail("BAD_MAPPING", `the ${part} mapping is missing`);
  }
  for (const part of [m.accounts, m.categories, m.funds, m.categoryFunds ?? {}]) {
    for (const v of Object.values(part)) if (typeof v !== "string" || !ID.test(v)) fail("BAD_MAPPING", "each name must go to one of this church's accounts or funds");
  }
}

class RowProblem extends Error {}
const problem = (message: string): never => { throw new RowProblem(message); };

/** One ChurchTrac transaction (or the two sides of one transfer) as entry lines. */
function linesFor(ctx: Ctx, mapping: BooksMapping, group: BooksTxn[]): LineInput[] {
  const accountNames = new Set(Object.keys(mapping.accounts).map(norm));
  const moneyAccount = (name: string, what: string) => {
    const id = lookup(mapping.accounts, name);
    if (!id) problem(`ChurchTrac account "${name}" isn't matched to one of our accounts`);
    const a = ctx.accounts.get(id!);
    if (!a) problem(`${what}: that account isn't one of this church's`);
    if (!isMoneyAccount(a!)) problem(`${a!.name} can't stand in for a ChurchTrac account: choose a bank, cash, card or loan account`);
    if (!Number(a!.active)) problem(`${a!.name} is switched off`);
    return a!;
  };
  const fundFor = (fundName: string, category: string) => {
    let id = fundName === NO_FUND ? lookup(mapping.categoryFunds, category) ?? lookup(mapping.funds, NO_FUND) : lookup(mapping.funds, fundName);
    if (!id && fundName === NO_FUND) id = ctx.generalFundId;
    if (!id) problem(`ChurchTrac fund "${fundName}" isn't matched to one of our funds`);
    const f = ctx.funds.get(id!);
    if (!f) problem("that fund isn't one of this church's");
    if (!Number(f!.active)) problem(`${f!.name} is switched off`);
    return f!;
  };

  const lines: LineInput[] = [];
  const isTransfer = group[0].kind === "account_transfer" || group[0].kind === "fund_transfer";
  for (const t of group) {
    const acct = moneyAccount(t.account, "account");
    for (const s of t.splits) {
      if (s.amountCents === 0) continue;
      const fund = fundFor(s.fund, s.category);
      const memo = (s.memo || t.payee || null)?.slice(0, 500) ?? null;
      lines.push({ accountId: acct.id, fundId: fund.id, amountCents: s.amountCents, memo });
      // The other side: an income or expense category, or, when the category names another
      // ChurchTrac account, that account (a transfer written as one row).
      const namesAccount = s.category && accountNames.has(norm(s.category));
      if (namesAccount) {
        const other = moneyAccount(s.category, "other account");
        if (other.id === acct.id) problem("money moved from an account to itself");
        if (group.length === 1) lines.push({ accountId: other.id, fundId: fund.id, amountCents: -s.amountCents, memo });
        continue;
      }
      if (isTransfer) continue; // the other row of the pair, or another fund's split, is the other side
      const catId = lookup(mapping.categories, s.category);
      if (!catId) problem(`ChurchTrac category "${s.category}" isn't matched to one of our accounts`);
      const cat = ctx.accounts.get(catId!);
      if (!cat) problem("that category's account isn't one of this church's");
      if (!isCategoryAccount(cat!)) problem(`${cat!.name} can't stand in for a ChurchTrac category: choose an income or expense account`);
      if (!Number(cat!.active)) problem(`${cat!.name} is switched off`);
      lines.push({ accountId: cat!.id, fundId: fund.id, amountCents: -s.amountCents, memo });
    }
  }

  // Money that changed funds goes through a net-assets account on both sides, so every fund still
  // balances, the same way Move money and releases post.
  const byFund = new Map<string, number>();
  for (const l of lines) byFund.set(l.fundId, (byFund.get(l.fundId) ?? 0) + l.amountCents);
  const off = [...byFund.entries()].filter(([, c]) => c !== 0);
  if (off.length) {
    if (!isTransfer) problem("this transaction moves money between funds without saying so");
    const givers = off.filter(([, c]) => c < 0).map(([f]) => ctx.funds.get(f)!);
    const takers = off.filter(([, c]) => c > 0).map(([f]) => ctx.funds.get(f)!);
    if (!givers.length || !takers.length) {
      problem(group.length === 1 ? "the other side of this transfer isn't in the file" : "the two sides of this transfer don't add up");
    }
    const restrictedOut = givers.filter((f) => f.restriction === "with_donor");
    if (takers.some((f) => f.restriction === "with_donor")) {
      problem(`money can't move into ${takers.find((f) => f.restriction === "with_donor")!.name}: a donor-restricted fund only receives gifts`);
    }
    if (restrictedOut.length) {
      // Restricted money leaving its fund is a release, and a release only goes to General.
      if (restrictedOut.length !== givers.length || takers.length !== 1 || takers[0].id !== ctx.generalFundId) {
        problem(`money leaves ${restrictedOut[0].name}, a donor-restricted fund: it can only be released to the General fund`);
      }
    }
    const via = restrictedOut.length ? ctx.releasesId : ctx.fundTransfersId;
    const giverNames = givers.map((f) => f.name).join(", ");
    const takerNames = takers.map((f) => f.name).join(", ");
    for (const [fundId, c] of off) {
      const toFund = c > 0;
      lines.push({ accountId: via, fundId, amountCents: -c, memo: restrictedOut.length ? (toFund ? `Released from ${giverNames}` : "Released to General") : toFund ? `From ${giverNames}` : `To ${takerNames}` });
    }
  }
  const nonZero = lines.filter((l) => l.amountCents !== 0);
  if (nonZero.length < 2) problem("nothing moved");
  return nonZero;
}

function describe(group: BooksTxn[]) {
  const t = group[0];
  const what = t.payee || t.splits[0]?.memo || t.splits[0]?.category || "Transaction";
  if (group.length !== 2) return what;
  const [from, to] = t.totalCents < 0 ? [t, group[1]] : [group[1], t];
  return `${what}: ${from.account} to ${to.account}`;
}

const canonical = (lines: { accountId: string; fundId: string; amountCents: number | bigint }[]) =>
  lines.map((l) => `${l.accountId}|${l.fundId}|${Number(l.amountCents)}`).sort().join(";");

/** What ChurchTrac rows are already on the books: key -> active entry (or how many generations were undone). */
async function existingImports(db: Db, churchId: string) {
  const rows = await db.selectFrom("acctJournalEntries as e")
    .leftJoin("acctJournalEntries as r", (j) => j.onRef("r.reversesEntryId", "=", "e.id"))
    .select(["e.id", "e.entryNumber", "e.idempotencyKey", "e.sourceId", "r.id as reversedBy"])
    .where("e.churchId", "=", churchId).where("e.sourceType", "=", "import").where("e.reversesEntryId", "is", null).execute();
  const byRow = new Map<string, { active: { id: string; entryNumber: number } | null; generations: number }>();
  for (const r of rows) {
    const m = /^churchtrac:(.+):(\d+)$/.exec(r.idempotencyKey);
    if (!m) continue;
    const x = byRow.get(m[1]) ?? { active: null, generations: 0 };
    x.generations = Math.max(x.generations, Number(m[2]));
    if (!r.reversedBy) x.active = { id: r.id, entryNumber: Number(r.entryNumber) };
    byRow.set(m[1], x);
  }
  return byRow;
}

async function plan(db: Db, churchId: string, file: BooksFile, mapping: BooksMapping, skipKeys: string[] = []): Promise<BooksPlan> {
  checkMapping(mapping);
  const ctx = await loadCtx(db, churchId);
  const skip = new Set(skipKeys);
  const existing = await existingImports(db, churchId);
  const groups = pairTransfers(file.transactions);

  // Names nobody has matched yet, so the screen can ask before anything is planned.
  const unmapped = { accounts: new Set<string>(), categories: new Set<string>(), funds: new Set<string>() };
  const accountNames = new Set(Object.keys(mapping.accounts).map(norm));
  for (const t of file.transactions) {
    if (!lookup(mapping.accounts, t.account)) unmapped.accounts.add(t.account);
    for (const s of t.splits) {
      if (s.category && !accountNames.has(norm(s.category)) && t.kind !== "account_transfer" && t.kind !== "fund_transfer" && !lookup(mapping.categories, s.category)) unmapped.categories.add(s.category);
      if (s.fund !== NO_FUND && !lookup(mapping.funds, s.fund)) unmapped.funds.add(s.fund);
    }
  }

  const rows: PlannedRow[] = [];
  const activeIds: string[] = [];
  for (const g of groups) {
    const key = g.map((t) => t.key).join("+");
    const first = g[0];
    const memoBits = [g.length === 2 ? `lines ${g[0].lines[0]} and ${g[1].lines[0]}` : `line${first.lines.length > 1 ? "s" : ""} ${first.lines.join(", ")}`, first.payee, first.ref && `ref ${first.ref}`].filter(Boolean);
    const row: PlannedRow = {
      key, lines: g.flatMap((t) => t.lines), date: first.date, description: describe(g),
      kindLabel: KIND_LABEL[first.kind ?? (first.totalCents >= 0 ? "in" : "out")],
      amountCents: Math.abs(first.totalCents) || first.splits.reduce((n, s) => n + Math.max(0, s.amountCents), 0),
      status: "ready", reason: null, memo: `From ChurchTrac, ${memoBits.join(", ")}`.slice(0, 500), entryLines: [], entryNumber: null,
    };
    rows.push(row);
    if (ctx.cutoverDate && first.date <= ctx.cutoverDate) {
      row.status = "before_start";
      row.reason = `Before the books start: already in the opening balances on ${ctx.cutoverDate}`;
      continue;
    }
    try {
      row.entryLines = linesFor(ctx, mapping, g);
    } catch (e) {
      if (!(e instanceof RowProblem)) throw e;
      row.status = skip.has(key) ? "skipped" : "problem";
      row.reason = e.message;
      continue;
    }
    const before = existing.get(key);
    if (before?.active) {
      row.status = "already_imported";
      row.entryNumber = before.active.entryNumber;
      activeIds.push(before.active.id);
      continue;
    }
    if (skip.has(key)) { row.status = "skipped"; row.reason = "Left out"; continue; }
    if (!ctx.cutoverDate) { row.status = "problem"; row.reason = "Choose the start day first"; continue; }
    if (ctx.lockedThroughDate && first.date <= ctx.lockedThroughDate) {
      row.status = "problem";
      row.reason = `The books are closed through ${ctx.lockedThroughDate}: reopen that month to bring this in`;
    }
  }

  // A row already on the books with different lines (the mapping changed) must not pass quietly.
  if (activeIds.length) {
    const lines = [];
    for (let i = 0; i < activeIds.length; i += 1000) {
      lines.push(...await db.selectFrom("acctJournalLines").select(["entryId", "accountId", "fundId", "amountCents"])
        .where("churchId", "=", churchId).where("entryId", "in", activeIds.slice(i, i + 1000)).execute());
    }
    const byEntry = new Map<string, typeof lines>();
    for (const l of lines) byEntry.set(l.entryId, [...(byEntry.get(l.entryId) ?? []), l]);
    for (const row of rows) {
      if (row.status !== "already_imported") continue;
      const id = existing.get(row.key)!.active!.id;
      if (canonical(byEntry.get(id) ?? []) !== canonical(row.entryLines)) {
        row.status = "problem";
        row.reason = `Already brought in as entry ${row.entryNumber}, but with other accounts or funds than you've chosen now: undo that import first, or match the names as before`;
      }
    }
  }

  const counts: Record<RowStatus, number> = { ready: 0, already_imported: 0, before_start: 0, problem: 0, skipped: 0 };
  for (const r of rows) counts[r.status]++;
  const dates = rows.map((r) => r.date).sort();
  let giftEntriesInRange = 0;
  if (dates.length) {
    let q = db.selectFrom("acctJournalEntries").select((eb) => eb.fn.countAll<number>().as("n"))
      .where("churchId", "=", churchId).where("sourceType", "=", "gift").where("reversesEntryId", "is", null)
      .where("entryDate", ">=", dates[0]).where("entryDate", "<=", dates[dates.length - 1]);
    if (ctx.cutoverDate) q = q.where("entryDate", ">", ctx.cutoverDate);
    const g = await q.executeTakeFirst();
    giftEntriesInRange = Number(g?.n ?? 0);
  }
  return {
    rows, counts, firstDate: dates[0] ?? null, lastDate: dates[dates.length - 1] ?? null,
    cutoverDate: ctx.cutoverDate, lockedThroughDate: ctx.lockedThroughDate, giftEntriesInRange,
    unmapped: { accounts: [...unmapped.accounts].sort(), categories: [...unmapped.categories].sort(), funds: [...unmapped.funds].sort() },
  };
}

export interface BooksImportInput {
  churchId: string;
  text: string;
  columns: BooksCsvMapping;
  mapping: BooksMapping;
  /** Rows (by key) the treasurer chose to leave out. Rows with a problem must be fixed or left out before anything posts. */
  skipKeys?: string[];
}

/** What would happen, without posting anything. */
export async function previewBooksImport(db: Kysely<AccountingDatabase>, input: BooksImportInput): Promise<BooksPlan> {
  const file = readBooksCsv(input.text, input.columns);
  return plan(db, input.churchId, file, input.mapping, input.skipKeys);
}

export interface BooksImportResult {
  importId: string | null;
  posted: number;
  alreadyImported: number;
  beforeStart: number;
  skipped: number;
  entryNumbers: { first: number; last: number } | null;
}

/**
 * Post every ready row, in one transaction under the church's lock: all of it or none of it.
 * Refused while any row still has a problem that wasn't left out on purpose.
 */
export async function importBooks(db: Kysely<AccountingDatabase>, input: BooksImportInput & { importedBy: string }): Promise<BooksImportResult> {
  const importedBy = text(input.importedBy, 64, "importedBy", true)!;
  const file = readBooksCsv(input.text, input.columns);
  return db.transaction().execute(async (trx) => {
    await lockChurch(trx, input.churchId);
    const p = await plan(trx, input.churchId, file, input.mapping, input.skipKeys);
    if (p.unmapped.accounts.length || p.unmapped.categories.length || p.unmapped.funds.length) {
      const names = [...p.unmapped.accounts, ...p.unmapped.categories, ...p.unmapped.funds];
      fail("NOT_MAPPED", `match every ChurchTrac name first (${names.length} left, e.g. "${names[0]}")`);
    }
    const problems = p.rows.filter((r) => r.status === "problem");
    if (problems.length) fail("ROWS_NEED_ATTENTION", `${problems.length} row(s) need attention first, e.g. line ${problems[0].lines[0]}: ${problems[0].reason}`);
    const ready = p.rows.filter((r) => r.status === "ready").sort((a, b) => a.date.localeCompare(b.date) || a.lines[0] - b.lines[0]);
    const existing = await existingImports(trx, input.churchId);
    const importId = ready.length ? newId() : null;
    let first = 0;
    let last = 0;
    for (const r of ready) {
      const gen = (existing.get(r.key)?.generations ?? 0) + 1;
      const posted = await postEntryInTransaction(trx, {
        churchId: input.churchId, entryDate: r.date, sourceType: "import", sourceId: `${IMPORT_PREFIX}${importId}:${r.key}`,
        idempotencyKey: `${KEY_PREFIX}${r.key}:${gen}`, postedBy: importedBy, memo: r.memo, lines: r.entryLines,
      });
      if (!first) first = posted.entry.entryNumber;
      last = posted.entry.entryNumber;
    }
    return {
      importId, posted: ready.length, alreadyImported: p.counts.already_imported, beforeStart: p.counts.before_start, skipped: p.counts.skipped,
      entryNumbers: first ? { first, last } : null,
    };
  });
}

export interface BooksImportSummary {
  importId: string;
  entries: number;
  undone: number;
  firstDate: string;
  lastDate: string;
  importedAt: string;
  importedBy: string;
  moneyInCents: number;
  moneyOutCents: number;
}

/** Every ChurchTrac import, newest first. */
export async function listBooksImports(db: Kysely<AccountingDatabase>, churchId: string): Promise<BooksImportSummary[]> {
  if (!ID.test(churchId)) fail("BAD_ID", "churchId must be an 11-character id");
  const entries = await db.selectFrom("acctJournalEntries as e")
    .leftJoin("acctJournalEntries as r", (j) => j.onRef("r.reversesEntryId", "=", "e.id"))
    .select(["e.id", "e.sourceId", "e.entryDate", "e.postedAt", "e.postedBy", "r.id as reversedBy"])
    .where("e.churchId", "=", churchId).where("e.sourceType", "=", "import").where("e.reversesEntryId", "is", null).execute();
  const lines = await db.selectFrom("acctJournalLines as l").innerJoin("acctJournalEntries as e", "e.id", "l.entryId").innerJoin("acctAccounts as a", "a.id", "l.accountId")
    .select(["l.entryId", "l.amountCents", "a.type", "a.systemRole"])
    .where("l.churchId", "=", churchId).where("e.sourceType", "=", "import").where("e.reversesEntryId", "is", null)
    .where("a.type", "in", ["income", "expense"]).execute();
  const flow = new Map<string, { in: number; out: number }>();
  for (const l of lines) {
    const f = flow.get(l.entryId) ?? { in: 0, out: 0 };
    if (l.type === "income") f.in -= Number(l.amountCents); else f.out += Number(l.amountCents);
    flow.set(l.entryId, f);
  }
  const byImport = new Map<string, BooksImportSummary>();
  for (const e of entries) {
    const m = /^churchtrac:([A-Za-z0-9_-]{11}):/.exec(e.sourceId ?? "");
    if (!m) continue;
    const s = byImport.get(m[1]) ?? { importId: m[1], entries: 0, undone: 0, firstDate: e.entryDate, lastDate: e.entryDate, importedAt: e.postedAt, importedBy: e.postedBy, moneyInCents: 0, moneyOutCents: 0 };
    s.entries++;
    if (e.reversedBy) s.undone++;
    if (e.entryDate < s.firstDate) s.firstDate = e.entryDate;
    if (e.entryDate > s.lastDate) s.lastDate = e.entryDate;
    if (e.postedAt < s.importedAt) s.importedAt = e.postedAt;
    if (!e.reversedBy) {
      const f = flow.get(e.id);
      if (f) { s.moneyInCents += f.in; s.moneyOutCents += f.out; }
    }
    byImport.set(m[1], s);
  }
  return [...byImport.values()].sort((a, b) => b.importedAt.localeCompare(a.importedAt));
}

/**
 * Undo one import: every entry it posted is reversed (on its own date, or the first open day if
 * that month is closed), in one transaction. Refused while any of them is matched to a bank line
 * or ticked on a finished statement, so the bank side never points at something undone.
 */
export async function undoBooksImport(db: Kysely<AccountingDatabase>, input: { churchId: string; importId: string; undoneBy: string; reason: string }) {
  if (!ID.test(input.importId)) fail("BAD_ID", "importId must be an 11-character id");
  const reason = text(input.reason, 300, "reason", true)!;
  const by = text(input.undoneBy, 64, "undoneBy", true)!;
  return db.transaction().execute(async (trx) => {
    await lockChurch(trx, input.churchId);
    const entries = await trx.selectFrom("acctJournalEntries as e")
      .leftJoin("acctJournalEntries as r", (j) => j.onRef("r.reversesEntryId", "=", "e.id"))
      .select(["e.id", "e.entryNumber", "r.id as reversedBy"])
      .where("e.churchId", "=", input.churchId).where("e.sourceType", "=", "import")
      .where("e.sourceId", "like", `${IMPORT_PREFIX}${input.importId}:%`).where("e.reversesEntryId", "is", null)
      .orderBy("e.entryNumber").execute();
    if (!entries.length) fail("NOT_FOUND", "no import with that id for this church");
    const live = entries.filter((e) => !e.reversedBy);
    if (!live.length) fail("ALREADY_UNDONE", "that import was already undone");
    const ids = live.map((e) => e.id);
    const matched = await trx.selectFrom("acctBankMatches").select("entryId").where("churchId", "=", input.churchId).where("entryId", "in", ids).limit(1).executeTakeFirst();
    if (matched) fail("MATCHED_TO_BANK", `entry ${live.find((e) => e.id === matched.entryId)?.entryNumber} is matched to a bank line: unmatch it on the Bank screen first`);
    const cleared = await trx.selectFrom("acctClearedItems").select("entryId").where("churchId", "=", input.churchId).where("entryId", "in", ids).limit(1).executeTakeFirst();
    if (cleared) fail("CLEARED_ON_STATEMENT", "part of this import is ticked on a bank statement check, so it can't be undone; record a correction instead");
    let n = 0;
    for (const e of live) {
      await reverseEntryInTransaction(trx, { churchId: input.churchId, entryId: e.id, postedBy: by, memo: `Undo ChurchTrac import: ${reason}`.slice(0, 500) });
      n++;
    }
    return { undone: n };
  });
}

// ---------- opening balances from ChurchTrac's Balance Sheet and Fund Sheet ----------

export interface OpeningFromReports {
  /** Each bank, cash, card or loan account's balance on the start day, in its natural sign (a $300 card balance owed is 30000). */
  accounts: { accountId: string; cents: number }[];
  /** Each fund's balance that day, as ChurchTrac's Fund Sheet shows it. */
  funds: { fundId: string; cents: number }[];
  /** Where the funds other than General are held: usually the main checking account. */
  mainAccountId: string;
}

/**
 * ChurchTrac reports what each account holds and what each fund holds, but not both at once.
 * The ledger needs each account's balance fund by fund, so each fund other than General is placed
 * in the main account first, then in the accounts holding the most, and General has the rest.
 * Account and fund totals must agree to the cent (assets less liabilities equal the funds), or
 * nothing is suggested.
 * Funds held somewhere else can be moved between accounts afterwards with Move money.
 */
export function splitOpeningBalances(accounts: Map<string, AcctAccountsTable>, funds: Map<string, AcctFundsTable>, generalFundId: string, input: OpeningFromReports): OpeningBalance[] {
  const fundRestricted = (id: string) => funds.get(id)?.restriction === "with_donor";
  const main = accounts.get(input.mainAccountId);
  if (!main || main.type !== "asset" || main.systemRole) fail("BAD_ACCOUNT", "the main account must be a bank or cash account");
  const byAccount = new Map<string, number>();
  for (const a of input.accounts) {
    const acc = accounts.get(a.accountId);
    if (!acc) fail("UNKNOWN_ACCOUNT", "an account isn't one of this church's");
    if (!isMoneyAccount(acc)) fail("BAD_ACCOUNT", `${acc.name} can't hold a ChurchTrac balance: choose a bank, cash, card or loan account`);
    if (!Number.isSafeInteger(a.cents)) fail("BAD_AMOUNT", "balances are whole cents");
    byAccount.set(acc.id, (byAccount.get(acc.id) ?? 0) + a.cents);
  }
  const byFund = new Map<string, number>();
  for (const f of input.funds) {
    if (!funds.has(f.fundId)) fail("UNKNOWN_FUND", "a fund isn't one of this church's");
    if (!Number.isSafeInteger(f.cents)) fail("BAD_AMOUNT", "balances are whole cents");
    byFund.set(f.fundId, (byFund.get(f.fundId) ?? 0) + f.cents);
  }
  let net = 0;
  for (const [id, c] of byAccount) net += accounts.get(id)!.type === "asset" ? c : -c;
  const fundsTotal = [...byFund.values()].reduce((s, c) => s + c, 0);
  if (net !== fundsTotal) {
    fail("REPORTS_DONT_AGREE", `the accounts add up to ${dollars(net)} (what the church has less what it owes) but the funds add up to ${dollars(fundsTotal)}: a difference of ${dollars(net - fundsTotal)}. Check both reports are for the same day.`);
  }
  // Each fund other than General fills the main account first, then the other bank and cash
  // accounts with the most in them, so no account's General share goes below zero unless the
  // funds hold more than the accounts. Donor-restricted funds are placed first. General takes
  // what is left in every account, and every card or loan balance.
  const left = new Map<string, number>();
  for (const [id, c] of byAccount) if (accounts.get(id)!.type === "asset") left.set(id, c);
  if (!left.has(main.id)) left.set(main.id, 0);
  const order = [main.id, ...[...left.keys()].filter((id) => id !== main.id).sort((x, y) => left.get(y)! - left.get(x)! || x.localeCompare(y))];
  const others = [...byFund.entries()].filter(([id, c]) => id !== generalFundId && c !== 0)
    .sort(([x], [y]) => Number(fundRestricted(y)) - Number(fundRestricted(x)) || (funds.get(x)?.name ?? x).localeCompare(funds.get(y)?.name ?? y));
  const out: OpeningBalance[] = [];
  const add = (accountId: string, fundId: string, cents: number) => {
    if (!cents) return;
    const hit = out.find((o) => o.accountId === accountId && o.fundId === fundId);
    if (hit) hit.amountCents += cents; else out.push({ accountId, fundId, amountCents: cents });
  };
  for (const [fundId, cents] of others) {
    let rest = cents;
    if (rest > 0) {
      for (const id of order) {
        const take = Math.min(rest, Math.max(0, left.get(id)!));
        if (take <= 0) continue;
        add(id, fundId, take);
        left.set(id, left.get(id)! - take);
        rest -= take;
        if (!rest) break;
      }
    }
    // An overdrawn fund, or more in the funds than in the accounts: the rest sits in the main account.
    if (rest) { add(main.id, fundId, rest); left.set(main.id, left.get(main.id)! - rest); }
  }
  for (const id of order) add(id, generalFundId, left.get(id)!);
  for (const [id, c] of byAccount) if (accounts.get(id)!.type === "liability") add(id, generalFundId, c);
  return out.filter((o) => o.amountCents !== 0);
}

/** Candidates for "checks written but not yet cashed" on the start day: rows on or before it the file doesn't mark cleared. */
export function unclearedBeforeStart(file: BooksFile, cutoverDate: string, mapping: Pick<BooksMapping, "accounts">) {
  return file.transactions
    .filter((t) => t.cleared === false && t.date <= cutoverDate && t.totalCents !== 0 && lookup(mapping.accounts, t.account))
    .map((t) => ({
      key: t.key, date: t.date, account: t.account, accountId: lookup(mapping.accounts, t.account)!,
      kind: (t.totalCents < 0 ? "outstanding_check" : "deposit_in_transit") as "outstanding_check" | "deposit_in_transit",
      amountCents: Math.abs(t.totalCents), payee: t.payee, ref: t.ref,
    }));
}

export interface OpeningFromChurchTracInput extends OpeningFromReports {
  churchId: string;
  cutoverDate: string;
  postedBy: string;
  today?: string;
  /** Checks not yet cashed and deposits not yet on the statement that day, on bank accounts. */
  cutoverItems?: CutoverItem[];
  statementBalances?: { accountId: string; amountCents: number }[];
}

/** The suggested split, for the screen to show before anything is posted. */
export async function previewOpeningFromChurchTrac(db: Kysely<AccountingDatabase>, input: { churchId: string } & OpeningFromReports) {
  const ctx = await loadCtx(db, input.churchId);
  if (ctx.cutoverDate) fail("ALREADY_OPENED", `the books already start after ${ctx.cutoverDate}`);
  return splitOpeningBalances(ctx.accounts, ctx.funds, ctx.generalFundId, input);
}

/** Posts the opening balances (through the regular opening-balances code) and closes the books through the start day. */
export async function openFromChurchTrac(db: Kysely<AccountingDatabase>, input: OpeningFromChurchTracInput) {
  const ctx = await loadCtx(db, input.churchId);
  const balances = splitOpeningBalances(ctx.accounts, ctx.funds, ctx.generalFundId, input);
  return postOpeningBalances(db, {
    churchId: input.churchId, cutoverDate: input.cutoverDate, postedBy: input.postedBy, today: input.today,
    balances, cutoverItems: input.cutoverItems, statementBalances: input.statementBalances,
  });
}

// ---------- the check against ChurchTrac's own reports ----------

export interface ChurchTracTotals {
  /** Income Statement: each category's total for the period, income and spending both positive. */
  incomeStatement?: { from: string; to: string; categories: { name: string; cents: number }[] };
  /** Balance Sheet: each account's balance on a day, in its natural sign (a card balance owed is positive). */
  balanceSheet?: { asOf: string; accounts: { name: string; cents: number }[] };
  /** Fund Sheet: each fund's balance on a day. */
  fundSheet?: { asOf: string; funds: { name: string; cents: number }[] };
}

export interface CheckRow {
  label: string;
  /** The ChurchTrac names behind this row. */
  from: string[];
  theirsCents: number | null;
  oursCents: number;
  differenceCents: number;
}

export interface CheckSection {
  kind: "income_statement" | "balance_sheet" | "fund_sheet";
  title: string;
  rows: CheckRow[];
  /** Names in their report we couldn't place: nothing to compare them with. */
  unmatched: string[];
  ok: boolean;
}

/**
 * Compares the books (plus any rows not posted yet, for a preview) with the totals ChurchTrac's
 * own reports show, account by account and fund by fund. Every difference is listed; nothing is
 * changed. Ours: income and expense accounts over the period; bank, cash, card and loan accounts,
 * and each fund (what it has less what it owes), on the day.
 */
export async function checkAgainstChurchTrac(
  db: Kysely<AccountingDatabase>,
  input: { churchId: string; mapping: BooksMapping; totals: ChurchTracTotals; pending?: { date: string; lines: LineInput[] }[] },
): Promise<{ ok: boolean; sections: CheckSection[] }> {
  checkMapping(input.mapping);
  const ctx = await loadCtx(db, input.churchId);
  const pending = input.pending ?? [];
  const sections: CheckSection[] = [];
  const isDate = (d: unknown) => typeof d === "string" && /^\d{4}-\d{2}-\d{2}$/.test(d);

  const sumsBetween = async (from: string | null, to: string) => {
    let q = db.selectFrom("acctJournalLines as l").innerJoin("acctJournalEntries as e", "e.id", "l.entryId")
      .select(["l.accountId", "l.fundId", (eb) => eb.fn.sum<string>("l.amountCents").as("s")])
      .where("l.churchId", "=", input.churchId).where("e.churchId", "=", input.churchId).where("e.entryDate", "<=", to);
    if (from) q = q.where("e.entryDate", ">=", from);
    const rows = (await q.groupBy(["l.accountId", "l.fundId"]).execute()).map((r) => ({ accountId: r.accountId, fundId: r.fundId, cents: Number(r.s) }));
    for (const p of pending) {
      if (p.date > to || (from && p.date < from)) continue;
      for (const l of p.lines) rows.push({ accountId: l.accountId, fundId: l.fundId, cents: l.amountCents });
    }
    return rows;
  };
  const naturalOf = (a: AcctAccountsTable, debit: number) => (a.type === "asset" || a.type === "expense" ? debit : -debit);
  const finish = (kind: CheckSection["kind"], title: string, rows: CheckRow[], unmatched: string[]): CheckSection =>
    ({ kind, title, rows, unmatched, ok: !unmatched.length && rows.every((r) => r.differenceCents === 0) });

  const is = input.totals.incomeStatement;
  if (is) {
    if (!isDate(is.from) || !isDate(is.to) || is.from > is.to) fail("BAD_DATE", "the income statement needs a from and to date");
    const theirs = new Map<string, { cents: number; names: string[] }>();
    const unmatched: string[] = [];
    for (const c of is.categories ?? []) {
      const id = lookup(input.mapping.categories, c.name);
      const a = id ? ctx.accounts.get(id) : undefined;
      if (!a) { unmatched.push(c.name); continue; }
      const x = theirs.get(a.id) ?? { cents: 0, names: [] };
      x.cents += c.cents;
      x.names.push(c.name);
      theirs.set(a.id, x);
    }
    const ours = new Map<string, number>();
    for (const r of await sumsBetween(is.from, is.to)) {
      const a = ctx.accounts.get(r.accountId)!;
      if (a.type !== "income" && a.type !== "expense") continue;
      ours.set(a.id, (ours.get(a.id) ?? 0) + naturalOf(a, r.cents));
    }
    const ids = new Set([...theirs.keys(), ...[...ours.entries()].filter(([, c]) => c !== 0).map(([id]) => id)]);
    const rows = [...ids].map((id) => {
      const a = ctx.accounts.get(id)!;
      const t = theirs.get(id);
      const o = ours.get(id) ?? 0;
      return { label: a.name, from: t?.names ?? [], theirsCents: t ? t.cents : null, oursCents: o, differenceCents: o - (t?.cents ?? 0), sort: `${a.type === "income" ? 0 : 1}${a.code}` };
    }).sort((x, y) => x.sort.localeCompare(y.sort)).map(({ sort: _s, ...r }) => r);
    sections.push(finish("income_statement", `Income and spending, ${is.from} to ${is.to}`, rows, unmatched));
  }

  const bs = input.totals.balanceSheet;
  if (bs) {
    if (!isDate(bs.asOf)) fail("BAD_DATE", "the balance sheet needs its date");
    const theirs = new Map<string, { cents: number; names: string[] }>();
    const unmatched: string[] = [];
    for (const c of bs.accounts ?? []) {
      const id = lookup(input.mapping.accounts, c.name);
      const a = id ? ctx.accounts.get(id) : undefined;
      if (!a) { unmatched.push(c.name); continue; }
      const x = theirs.get(a.id) ?? { cents: 0, names: [] };
      x.cents += c.cents;
      x.names.push(c.name);
      theirs.set(a.id, x);
    }
    const ours = new Map<string, number>();
    for (const r of await sumsBetween(null, bs.asOf)) {
      const a = ctx.accounts.get(r.accountId)!;
      if (!isMoneyAccount(a)) continue;
      ours.set(a.id, (ours.get(a.id) ?? 0) + (a.type === "asset" ? r.cents : -r.cents));
    }
    const mapped = new Set(Object.values(input.mapping.accounts));
    const ids = new Set([...theirs.keys(), ...[...ours.entries()].filter(([id, c]) => c !== 0 && mapped.has(id)).map(([id]) => id)]);
    const rows = [...ids].map((id) => {
      const a = ctx.accounts.get(id)!;
      const t = theirs.get(id);
      const o = ours.get(id) ?? 0;
      return { label: a.name, from: t?.names ?? [], theirsCents: t ? t.cents : null, oursCents: o, differenceCents: o - (t?.cents ?? 0) };
    });
    sections.push(finish("balance_sheet", `Accounts on ${bs.asOf}`, rows, unmatched));
  }

  const fs = input.totals.fundSheet;
  if (fs) {
    if (!isDate(fs.asOf)) fail("BAD_DATE", "the fund sheet needs its date");
    const theirs = new Map<string, { cents: number; names: string[] }>();
    const unmatched: string[] = [];
    for (const c of fs.funds ?? []) {
      const id = lookup(input.mapping.funds, c.name);
      const f = id ? ctx.funds.get(id) : undefined;
      if (!f) { unmatched.push(c.name); continue; }
      const x = theirs.get(f.id) ?? { cents: 0, names: [] };
      x.cents += c.cents;
      x.names.push(c.name);
      theirs.set(f.id, x);
    }
    // A fund's balance is what it has less what it owes: its asset and liability lines.
    const ours = new Map<string, number>();
    for (const r of await sumsBetween(null, fs.asOf)) {
      const a = ctx.accounts.get(r.accountId)!;
      if (a.type !== "asset" && a.type !== "liability") continue;
      ours.set(r.fundId, (ours.get(r.fundId) ?? 0) + r.cents);
    }
    const ids = new Set([...theirs.keys(), ...[...ours.entries()].filter(([, c]) => c !== 0).map(([id]) => id)]);
    const rows = [...ids].map((id) => {
      const f = ctx.funds.get(id)!;
      const t = theirs.get(id);
      const o = ours.get(id) ?? 0;
      return { label: f.name, from: t?.names ?? [], theirsCents: t ? t.cents : null, oursCents: o, differenceCents: o - (t?.cents ?? 0) };
    }).sort((x, y) => (x.label === ctx.funds.get(ctx.generalFundId)?.name ? -1 : y.label === ctx.funds.get(ctx.generalFundId)?.name ? 1 : x.label.localeCompare(y.label)));
    sections.push(finish("fund_sheet", `Funds on ${fs.asOf}`, rows, unmatched));
  }
  return { ok: sections.every((s) => s.ok), sections };
}

/** The preview and the check in one go: the books as they would be after the import, compared with ChurchTrac's totals. */
export async function previewWithCheck(db: Kysely<AccountingDatabase>, input: BooksImportInput & { totals?: ChurchTracTotals }) {
  const preview = await previewBooksImport(db, input);
  const check = input.totals && (input.totals.incomeStatement || input.totals.balanceSheet || input.totals.fundSheet)
    ? await checkAgainstChurchTrac(db, {
      churchId: input.churchId, mapping: input.mapping, totals: input.totals,
      pending: preview.rows.filter((r) => r.status === "ready").map((r) => ({ date: r.date, lines: r.entryLines })),
    })
    : null;
  return { preview, check };
}
