// GENERATED from the accounting package (for-his-glory/accounting). Do not edit here:
// change it there, run its tests, then `node scripts/sync-to-api.mjs`.
import { createHash } from "node:crypto";
import { fail } from "../money/common.js";
import { parseAmount, parseBankDate, parseCsv } from "../bank/csv.js";

// Reading the books a church kept in ChurchTrac (docs/churchtrac-export-research.md).
//
// ChurchTrac keeps a single-entry, cash-based checkbook: accounts (bank, card, petty cash),
// income and expense categories, funds, and transactions that can be split over several
// categories and funds. Its transaction list comes out of the accounting search as a CSV with
// no header row, so the treasurer tells us once which column holds what.
//
// NOT YET CONFIRMED against a real export (we expect one in January 2027). What is assumed:
//  - Columns seen in other vendors' guides: Date, Ref, Payee/Description, Account, Total. Type,
//    category, fund, memo, split amount and a cleared flag may or may not be there; every one of
//    them is optional here.
//  - Amounts are signed: money into the account is positive, money out negative. If the file
//    shows every amount positive, `signs: "by_type"` takes the direction from the type column.
//  - A split transaction is several rows in a row that repeat the date, ref, payee, account and
//    total, each with its own category, fund and split amount. A row with no date and no account
//    continues the transaction above it.
//  - A transfer between accounts is either two rows (one in each account, opposite amounts, same
//    day) or one row whose category names the other account. A transfer between funds is one
//    transaction whose splits move money from one fund to another inside one account, or two
//    rows with opposite amounts.

export interface BooksCsvMapping {
  /** Column numbers, counting from 0. */
  date: number;
  account: number;
  /** The transaction's total. At least one of total and amount. */
  total?: number;
  /** One split's amount, when the file has a row per split. */
  amount?: number;
  ref?: number;
  payee?: number;
  type?: number;
  category?: number;
  fund?: number;
  memo?: number;
  /** A cleared or reconciled mark ("R", "Yes", "x", "✓"), used to find checks not yet cashed on the start day. */
  cleared?: number;
  dateOrder?: "MDY" | "DMY" | "YMD";
  /** ChurchTrac's files have no header row. Left out: a first row whose date and amount can't be read is taken as headers. */
  hasHeader?: boolean;
  /** "signed" (default): money out is negative. "by_type": amounts are all positive and the type column says which way. */
  signs?: "signed" | "by_type";
}

export type TxnKind = "in" | "out" | "account_transfer" | "fund_transfer";

export interface BooksSplit {
  category: string;
  fund: string;
  /** Signed: positive is money into the transaction's account. */
  amountCents: number;
  memo: string;
}

export interface BooksTxn {
  /** Fingerprint of the transaction, plus how many identical ones came before it in this file. */
  key: string;
  /** Line numbers in the file, counting from 1. */
  lines: number[];
  date: string;
  ref: string;
  payee: string;
  account: string;
  kind: TxnKind | null;
  typeText: string;
  /** Signed, positive into the account. The sum of the splits. */
  totalCents: number;
  splits: BooksSplit[];
  /** null when the file has no cleared column. */
  cleared: boolean | null;
}

export interface BooksFile {
  transactions: BooksTxn[];
  /** Lines with no amount at all (headings, notes), left out. */
  skippedLines: number[];
  /** Line 1, when it was taken as headers. */
  headerLine: number | null;
}

/** What a blank category or fund is called on the mapping screen. ChurchTrac has no category by these names. */
export const NO_CATEGORY_IN = "(no category: money in)";
export const NO_CATEGORY_OUT = "(no category: money out)";
export const NO_FUND = "(no fund)";

export const norm = (s: string) => s.trim().toLowerCase().replace(/\s+/g, " ");

/** ChurchTrac's transaction types (and the usual words for them) to what they do. Unknown words are an error. */
export function kindOf(typeText: string): TxnKind | null | undefined {
  const t = norm(typeText);
  if (!t) return null;
  if (/transfer/.test(t)) return /fund/.test(t) ? "fund_transfer" : "account_transfer";
  if (/deposit|credit|income|receipt|contribution|refund received/.test(t)) return "in";
  if (/expense|charge|check|cheque|debit|payment|withdraw|bill|purchase/.test(t)) return "out";
  return undefined;
}

const CLEARED = /^(r|c|x|y|yes|true|cleared|reconciled|✓|✔)$/i;

export function readBooksCsv(text: string, mapping: BooksCsvMapping): BooksFile {
  if (typeof text !== "string") fail("BAD_INPUT", "the file must be text");
  if (text.length > 20_000_000) fail("TOO_LARGE", "that file is too big for one import");
  const all = parseCsv(text);
  if (!all.length) fail("EMPTY_FILE", "the file has no lines");

  const cols: [keyof BooksCsvMapping, boolean][] = [
    ["date", true], ["account", true], ["total", false], ["amount", false], ["ref", false], ["payee", false],
    ["type", false], ["category", false], ["fund", false], ["memo", false], ["cleared", false],
  ];
  const used = new Map<number, string>();
  for (const [name, required] of cols) {
    const c = mapping[name];
    if (c === undefined || c === null) {
      if (required) fail("BAD_MAPPING", `say which column holds the ${name}`);
      continue;
    }
    if (typeof c !== "number" || !Number.isInteger(c) || c < 0 || c > 200) fail("BAD_MAPPING", `${name}: column numbers start at 0`);
    if (used.has(c)) fail("BAD_MAPPING", `column ${c + 1} is chosen for both ${used.get(c)} and ${name}`);
    used.set(c, name);
  }
  if (mapping.total === undefined && mapping.amount === undefined) fail("BAD_MAPPING", "say which column holds the amount");
  const signs = mapping.signs ?? "signed";
  if (signs !== "signed" && signs !== "by_type") fail("BAD_MAPPING", "signs is signed or by_type");
  if (signs === "by_type" && mapping.type === undefined) fail("BAD_MAPPING", "to take the direction from the type, say which column holds the type");

  const cellOf = (r: string[], c: number | undefined) => (c === undefined ? "" : (r[c] ?? "").replace(/\s+/g, " ").trim());
  const moneyCol = mapping.amount ?? mapping.total!;

  let start = 0;
  let headerLine: number | null = null;
  const firstAmount = parseAmount(cellOf(all[0], moneyCol));
  const looksLikeHeader = parseBankDate(cellOf(all[0], mapping.date), mapping.dateOrder) === null && (firstAmount === null || Number.isNaN(firstAmount));
  if (mapping.hasHeader === true || (mapping.hasHeader === undefined && looksLikeHeader)) { start = 1; headerLine = 1; }

  interface Draft { txn: BooksTxn; totalText: string; groupKey: string }
  const expectedTotal = (d: Draft): number | null => {
    const total = parseAmount(d.totalText);
    if (total === null || Number.isNaN(total)) return null;
    if (signs === "by_type" && d.txn.kind === "in") return Math.abs(total);
    if (signs === "by_type" && d.txn.kind === "out") return -Math.abs(total);
    return total;
  };
  const drafts: Draft[] = [];
  const errors: string[] = [];
  const skippedLines: number[] = [];
  let current: Draft | null = null;

  for (let i = start; i < all.length; i++) {
    const r = all[i];
    const lineNo = i + 1;
    const cell = (c: number | undefined) => cellOf(r, c);
    const dateText = cell(mapping.date);
    const account = cell(mapping.account);
    const totalText = cell(mapping.total);
    const amountText = mapping.amount !== undefined ? cell(mapping.amount) : totalText;
    const amount = parseAmount(amountText);
    if (amount === null) { skippedLines.push(lineNo); continue; }
    if (Number.isNaN(amount)) { errors.push(`line ${lineNo}: "${amountText}" isn't an amount`); continue; }
    const total = mapping.total !== undefined ? parseAmount(totalText) : null;
    if (Number.isNaN(total)) { errors.push(`line ${lineNo}: "${totalText}" isn't an amount`); continue; }

    // A row with no date and no account carries one more split of the transaction above it.
    const prev = current as Draft | null;
    const continuation: boolean = !dateText && !account && prev !== null && mapping.amount !== undefined;
    const date: string | null = continuation ? prev!.txn.date : parseBankDate(dateText, mapping.dateOrder);
    if (!date) { errors.push(`line ${lineNo}: "${dateText}" isn't a date`); continue; }
    if (!continuation && !account) { errors.push(`line ${lineNo}: no account`); continue; }

    const typeText: string = continuation ? prev!.txn.typeText : cell(mapping.type);
    const kind = kindOf(typeText);
    if (kind === undefined) { errors.push(`line ${lineNo}: "${typeText}" isn't a kind of transaction we know (deposit, expense, transfer)`); continue; }
    let signed = amount;
    if (signs === "by_type") {
      if (kind === "in") signed = Math.abs(amount);
      else if (kind === "out") signed = -Math.abs(amount);
    }
    const ref: string = continuation ? prev!.txn.ref : cell(mapping.ref);
    const payee: string = continuation ? prev!.txn.payee : cell(mapping.payee);
    const acct: string = continuation ? prev!.txn.account : account;
    const clearedText = cell(mapping.cleared);
    const cleared = mapping.cleared === undefined ? null : CLEARED.test(clearedText);
    const isTransfer = kind === "account_transfer" || kind === "fund_transfer";
    let category = cell(mapping.category);
    if (!category && !isTransfer) category = signed >= 0 ? NO_CATEGORY_IN : NO_CATEGORY_OUT;
    const fund = cell(mapping.fund) || NO_FUND;
    const split: BooksSplit = { category, fund, amountCents: signed, memo: cell(mapping.memo) };

    // Rows of one split transaction repeat its date, ref, payee, account, type and total. When
    // the file has the total, a transaction is complete once its splits reach it, so two identical
    // $10 petty-cash rows in a row stay two transactions rather than one of $20.
    const groupKey: string = [date, ref, payee, acct, norm(typeText), totalText].join("|");
    const complete = prev !== null && mapping.total !== undefined && prev.txn.totalCents === expectedTotal(prev);
    if (mapping.amount !== undefined && prev && (continuation || (prev.groupKey === groupKey && !complete))) {
      prev.txn.splits.push(split);
      prev.txn.lines.push(lineNo);
      prev.txn.totalCents += signed;
      if (cleared !== null) prev.txn.cleared = prev.txn.cleared || cleared;
      continue;
    }
    current = {
      groupKey,
      totalText,
      txn: { key: "", lines: [lineNo], date, ref, payee, account: acct, kind, typeText, totalCents: signed, splits: [split], cleared },
    };
    drafts.push(current);
    // Only rows with a split column can be grouped; a file of totals is one row per transaction.
    if (mapping.amount === undefined) current = null;
  }

  // Each transaction's splits must add up to its total, when the file has both.
  if (mapping.amount !== undefined && mapping.total !== undefined) {
    for (const d of drafts) {
      const expected = expectedTotal(d);
      if (expected === null) continue;
      if (expected !== d.txn.totalCents) {
        errors.push(`line${d.txn.lines.length > 1 ? "s" : ""} ${d.txn.lines.join(", ")}: the splits add up to ${(d.txn.totalCents / 100).toFixed(2)} but the total says ${(expected / 100).toFixed(2)}`);
      }
    }
  }
  if (errors.length) fail("BAD_CSV", `${errors.length} line(s) couldn't be read: ${errors.slice(0, 5).join("; ")}${errors.length > 5 ? "; ..." : ""}`);
  if (!drafts.length) fail("EMPTY_FILE", "the file has no money lines");
  if (drafts.length > 50_000) fail("TOO_LARGE", "that file has too many transactions for one import");

  // A fingerprint per transaction, plus how many identical ones came before it in this file, so
  // two identical $20 petty-cash rows on one day stay two, and the same file twice adds neither again.
  const seen = new Map<string, number>();
  for (const d of drafts) {
    const t = d.txn;
    const content = [t.date, norm(t.account), norm(t.ref), norm(t.payee), t.kind ?? "", t.totalCents,
      ...t.splits.map((s) => `${norm(s.category)}~${norm(s.fund)}~${s.amountCents}`)].join("|");
    const base = createHash("sha256").update(content).digest("hex").slice(0, 32);
    const n = (seen.get(base) ?? 0) + 1;
    seen.set(base, n);
    t.key = `${base}.${n}`;
  }
  return { transactions: drafts.map((d) => d.txn), skippedLines, headerLine };
}

/** The names the file uses, with how many transactions use each, for the mapping screen. */
export function namesInFile(file: BooksFile) {
  const count = (m: Map<string, number>, k: string) => m.set(k, (m.get(k) ?? 0) + 1);
  const accounts = new Map<string, number>();
  const categories = new Map<string, number>();
  const funds = new Map<string, number>();
  for (const t of file.transactions) {
    count(accounts, t.account);
    for (const s of t.splits) {
      if (s.category) count(categories, s.category);
      count(funds, s.fund);
    }
  }
  const list = (m: Map<string, number>) => [...m.entries()].map(([name, uses]) => ({ name, uses })).sort((a, b) => a.name.localeCompare(b.name));
  // A category that names an account is the other side of a transfer, not income or spending.
  const accountNames = new Set([...accounts.keys()].map(norm));
  return {
    accounts: list(accounts),
    categories: list(categories).filter((c) => !accountNames.has(norm(c.name))),
    funds: list(funds),
  };
}

/**
 * A report ChurchTrac prints (Balance Sheet, Fund Sheet, Income Statement) saved as CSV, read as
 * name and amount pairs: on each row, the first cell with letters is the name and the last cell
 * that reads as an amount is the amount. Headings (no amount) and total lines ("Total Income")
 * are left out. Assumed layout, to confirm with a real export.
 */
export function readReportCsv(text: string): { name: string; cents: number }[] {
  if (typeof text !== "string" || text.length > 5_000_000) fail("BAD_INPUT", "that report is too big");
  const out: { name: string; cents: number }[] = [];
  for (const r of parseCsv(text)) {
    const name = r.map((c) => c.replace(/\s+/g, " ").trim()).find((c) => /[A-Za-z]/.test(c) && Number.isNaN(parseAmount(c)));
    let cents: number | null = null;
    for (let i = r.length - 1; i >= 0; i--) {
      const v = parseAmount(r[i]);
      if (v !== null && !Number.isNaN(v)) { cents = v; break; }
    }
    if (!name || cents === null) continue;
    if (/^(total|net|grand total)\b/i.test(name)) continue;
    out.push({ name, cents });
  }
  return out;
}
