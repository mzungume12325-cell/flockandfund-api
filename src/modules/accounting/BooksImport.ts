import type { Ctx } from "./AccountingService.js";
import { LedgerError } from "./core/errors.js";
import { churchToday } from "./core/close/monthClose.js";
import { namesInFile, readBooksCsv, readReportCsv, type BooksCsvMapping } from "./core/import/churchtracCsv.js";
import {
  checkAgainstChurchTrac, importBooks, listBooksImports, openFromChurchTrac, previewOpeningFromChurchTrac, previewWithCheck,
  unclearedBeforeStart, undoBooksImport, type BooksMapping, type ChurchTracTotals
} from "./core/import/churchtracBooks.js";
import type { CutoverItem } from "./core/opening/openingBalances.js";

/**
 * Bringing a church's ChurchTrac books in (the treasurer's "Bring in your ChurchTrac books"
 * screen). The file travels with every request instead of being stored: nothing about it is kept
 * except the entries it posts, which say which import and which line they came from.
 */

const fail = (code: string, message: string): never => { throw new LedgerError(code, message); };
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const str = (v: unknown): string => (typeof v === "string" ? v : "");
const textOf = (b: Record<string, unknown>) => {
  const t = b.text;
  if (typeof t !== "string" || !t.trim()) fail("EMPTY_FILE", "choose the file ChurchTrac saved");
  return t as string;
};

function columnsOf(b: Record<string, unknown>): BooksCsvMapping {
  const c = obj(b.columns);
  const out: Record<string, unknown> = {};
  for (const k of [
    "date", "account", "total", "amount", "ref", "payee", "type", "category", "fund", "memo", "cleared"
  ]) {
    if (c[k] === undefined || c[k] === null || c[k] === "") continue;
    const n = Number(c[k]);
    if (!Number.isInteger(n)) fail("BAD_MAPPING", `the ${k} column must be a column number`);
    out[k] = n;
  }
  if (c.dateOrder === "MDY" || c.dateOrder === "DMY" || c.dateOrder === "YMD") out.dateOrder = c.dateOrder;
  if (typeof c.hasHeader === "boolean") out.hasHeader = c.hasHeader;
  if (c.signs === "signed" || c.signs === "by_type") out.signs = c.signs;
  return out as unknown as BooksCsvMapping;
}

function namesMap(v: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, x] of Object.entries(obj(v))) if (typeof x === "string" && x) out[k] = x;
  return out;
}

function mappingOf(b: Record<string, unknown>): BooksMapping {
  const m = obj(b.mapping);
  return { accounts: namesMap(m.accounts), categories: namesMap(m.categories), funds: namesMap(m.funds), categoryFunds: namesMap(m.categoryFunds) };
}

const lines = (v: unknown) => (Array.isArray(v) ? v : []).map((x) => ({ name: str(obj(x).name), cents: Number(obj(x).cents) }))
  .filter((x) => x.name && Number.isSafeInteger(x.cents));

function totalsOf(v: unknown): ChurchTracTotals {
  const t = obj(v);
  const out: ChurchTracTotals = {};
  const is = obj(t.incomeStatement);
  if (Array.isArray(is.categories) && is.categories.length) out.incomeStatement = { from: str(is.from), to: str(is.to), categories: lines(is.categories) };
  const bs = obj(t.balanceSheet);
  if (Array.isArray(bs.accounts) && bs.accounts.length) out.balanceSheet = { asOf: str(bs.asOf), accounts: lines(bs.accounts) };
  const fs = obj(t.fundSheet);
  if (Array.isArray(fs.funds) && fs.funds.length) out.fundSheet = { asOf: str(fs.asOf), funds: lines(fs.funds) };
  return out;
}

/** Step 1: read the file with the chosen columns; the names it uses, a few rows to check the columns by, and the lines left out. */
export async function readBooks(ctx: Ctx, b: Record<string, unknown>) {
  const text = textOf(b);
  const file = readBooksCsv(text, columnsOf(b));
  const settings = await ctx.db.selectFrom("acctSettings").select(["cutoverDate"]).where("churchId", "=", ctx.churchId).executeTakeFirst();
  const dates = file.transactions.map((t) => t.date).sort();
  const cutover = str(b.cutoverDate) || settings?.cutoverDate || null;
  return {
    transactions: file.transactions.length,
    firstDate: dates[0] ?? null,
    lastDate: dates[dates.length - 1] ?? null,
    skippedLines: file.skippedLines,
    headerLine: file.headerLine,
    names: namesInFile(file),
    sample: file.transactions.slice(0, 8).map((t) => ({ lines: t.lines, date: t.date, ref: t.ref, payee: t.payee, account: t.account, kind: t.kind, totalCents: t.totalCents, splits: t.splits })),
    hasCleared: file.transactions.some((t) => t.cleared !== null),
    uncashed: cutover ? unclearedBeforeStart(file, cutover, mappingOf(b)) : []
  };
}

/** A report ChurchTrac printed (Balance Sheet, Fund Sheet, Income Statement), saved as CSV: its names and amounts. */
export const readReport = async (_ctx: Ctx, b: Record<string, unknown>) => ({ lines: readReportCsv(textOf(b)) });

const importInput = (ctx: Ctx, b: Record<string, unknown>) => ({
  churchId: ctx.churchId,
  text: textOf(b),
  columns: columnsOf(b),
  mapping: mappingOf(b),
  skipKeys: Array.isArray(b.skipKeys) ? b.skipKeys.filter((k): k is string => typeof k === "string") : []
});

/** Step 3: every row, what it would post and any problem; plus the check against ChurchTrac's totals, if given. Posts nothing. */
export async function previewBooks(ctx: Ctx, b: Record<string, unknown>) {
  const { preview, check } = await previewWithCheck(ctx.db, { ...importInput(ctx, b), totals: totalsOf(b.totals) });
  const accounts = new Map((await ctx.db.selectFrom("acctAccounts").select(["id", "name"]).where("churchId", "=", ctx.churchId).execute()).map((a) => [a.id, a.name]));
  const funds = new Map((await ctx.db.selectFrom("acctFunds").select(["id", "name"]).where("churchId", "=", ctx.churchId).execute()).map((f) => [f.id, f.name]));
  return {
    ...preview,
    rows: preview.rows.map(({ entryLines, ...r }) => ({
      ...r,
      entryLines: entryLines.map((l) => ({ accountName: accounts.get(l.accountId) ?? "", fundName: funds.get(l.fundId) ?? "", amountCents: l.amountCents }))
    })),
    check
  };
}

/** Step 4: post every ready row, all or nothing. */
export const importBooksNow = (ctx: Ctx, b: Record<string, unknown>) => importBooks(ctx.db, { ...importInput(ctx, b), importedBy: ctx.who });

/** The check on its own, against the books as they are now. */
export const checkBooks = (ctx: Ctx, b: Record<string, unknown>) => checkAgainstChurchTrac(ctx.db, { churchId: ctx.churchId, mapping: mappingOf(b), totals: totalsOf(b.totals) });

export const booksImports = (ctx: Ctx) => listBooksImports(ctx.db, ctx.churchId);

export const undoBooks = (ctx: Ctx, importId: string, b: Record<string, unknown>) =>
  undoBooksImport(ctx.db, { churchId: ctx.churchId, importId, undoneBy: ctx.who, reason: str(b.reason) });

function openingOf(b: Record<string, unknown>) {
  const accounts = (Array.isArray(b.accounts) ? b.accounts : []).map((x) => ({ accountId: str(obj(x).accountId), cents: Number(obj(x).cents) }));
  const funds = (Array.isArray(b.funds) ? b.funds : []).map((x) => ({ fundId: str(obj(x).fundId), cents: Number(obj(x).cents) }));
  if (!accounts.length || !funds.length) fail("NOTHING_TO_OPEN", "enter the Balance Sheet and the Fund Sheet for the day before the books start");
  return { accounts, funds, mainAccountId: str(b.mainAccountId) };
}

/** Step 2 (only before the books start): how the Balance Sheet and Fund Sheet become each account's balance by fund. */
export async function previewOpening(ctx: Ctx, b: Record<string, unknown>) {
  const split = await previewOpeningFromChurchTrac(ctx.db, { churchId: ctx.churchId, ...openingOf(b) });
  return { balances: split };
}

/** Post the opening balances from ChurchTrac's reports and close the books through the day before the start. */
export async function openBooks(ctx: Ctx, b: Record<string, unknown>) {
  const s = await ctx.db.selectFrom("acctSettings").select(["timeZone"]).where("churchId", "=", ctx.churchId).executeTakeFirst();
  if (!s) fail("CHURCH_NOT_SET_UP", "accounting isn't switched on for this church yet");
  const items: CutoverItem[] = (Array.isArray(b.cutoverItems) ? b.cutoverItems : []).map((x) => {
    const i = obj(x);
    const kind = i.kind === "deposit_in_transit" ? "deposit_in_transit" : "outstanding_check";
    return { kind, accountId: str(i.accountId), itemDate: str(i.itemDate), amountCents: Number(i.amountCents), payeeOrMemo: str(i.payeeOrMemo) || null, checkNumber: str(i.checkNumber) || null };
  });
  const statementBalances = (Array.isArray(b.statementBalances) ? b.statementBalances : [])
    .map((x) => ({ accountId: str(obj(x).accountId), amountCents: Number(obj(x).amountCents) }));
  const r = await openFromChurchTrac(ctx.db, {
    churchId: ctx.churchId,
    cutoverDate: str(b.cutoverDate),
    postedBy: ctx.who,
    today: churchToday(s!.timeZone),
    ...openingOf(b),
    cutoverItems: items,
    statementBalances
  });
  return { entryNumber: r.posted.entry.entryNumber, items: r.items.length, cutoverDate: str(b.cutoverDate) };
}
