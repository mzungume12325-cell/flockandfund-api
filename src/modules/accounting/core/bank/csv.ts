// GENERATED from the accounting package (for-his-glory/accounting). Do not edit here:
// change it there, run its tests, then `node scripts/sync-to-api.mjs`.
import { createHash } from "node:crypto";
import { isIsoDate } from "../dates.js";
import { fail } from "../money/common.js";

// Reading the CSV files banks let you download. There's no standard layout, so the treasurer
// tells us once per bank account which columns hold what (the screen remembers it), and we
// read amounts as exact cents (never through floating point).

/** A column by its header text (case and spaces ignored) or by number, counting from 0. */
export type Column = string | number;

export interface CsvMapping {
  date: Column;
  description: Column | Column[];
  /** One signed amount column... */
  amount?: Column;
  /** ...or money out and money in in separate columns. */
  debit?: Column;
  credit?: Column;
  checkNumber?: Column;
  /** The bank's own id for the line, if the file has one. */
  id?: Column;
  /** How dates are written when they aren't YYYY-MM-DD. US banks: "MDY". */
  dateOrder?: "MDY" | "DMY" | "YMD";
  /**
   * Flip every amount. Use it for a card account whose file shows charges as positive: the
   * ledger wants a card charge negative (it adds to what the church owes).
   */
  flipSign?: boolean;
  /** Default true: the first row is headers. */
  hasHeader?: boolean;
}

export interface BankRow {
  date: string;
  amountCents: number;
  description: string;
  checkNumber: string | null;
  externalId: string;
}

/** RFC 4180 CSV: quoted fields, doubled quotes, commas and line breaks inside quotes, CRLF or LF, a leading BOM. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  let i = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  for (; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; } else quoted = false;
      } else field += ch;
    } else if (ch === '"' && field === "") quoted = true;
    else if (ch === ",") { row.push(field); field = ""; }
    else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(field); field = "";
      if (row.some((f) => f.trim() !== "")) rows.push(row);
      row = [];
    } else field += ch;
  }
  if (quoted) fail("BAD_CSV", "the file ends inside a quoted field");
  row.push(field);
  if (row.some((f) => f.trim() !== "")) rows.push(row);
  return rows;
}

/** "$1,234.56", "-12.00", "(12.00)", "12.5", "" -> cents, exactly. */
export function parseAmount(raw: string): number | null {
  let s = raw.trim().replace(/[$£€\s]/g, "").replace(/,/g, "");
  if (s === "") return null;
  let negative = false;
  if (/^\(.*\)$/.test(s)) { negative = true; s = s.slice(1, -1); }
  if (s.endsWith("-")) { negative = !negative; s = s.slice(0, -1); }
  if (s.startsWith("-")) { negative = !negative; s = s.slice(1); } else if (s.startsWith("+")) s = s.slice(1);
  const m = /^(\d+)(?:\.(\d{1,2}))?$/.exec(s);
  if (!m) return NaN;
  const cents = Number(m[1]) * 100 + Number((m[2] ?? "").padEnd(2, "0"));
  if (!Number.isSafeInteger(cents) || cents > 1_000_000_000_000) return NaN;
  return negative ? -cents : cents;
}

export function parseBankDate(raw: string, order: "MDY" | "DMY" | "YMD" = "MDY"): string | null {
  const s = raw.trim().split(/[ T]/)[0];
  if (isIsoDate(s as unknown)) return s;
  const parts = s.split(/[/.-]/);
  if (parts.length !== 3 || parts.some((p) => !/^\d+$/.test(p))) return null;
  let [y, m, d] = order === "YMD" ? parts : order === "DMY" ? [parts[2], parts[1], parts[0]] : [parts[2], parts[0], parts[1]];
  if (y.length === 2) y = `20${y}`;
  const iso = `${y.padStart(4, "0")}-${m.padStart(2, "0")}-${d.padStart(2, "0")}`;
  return isIsoDate(iso) ? iso : null;
}

const norm = (s: string) => s.trim().toLowerCase().replace(/\s+/g, " ");

/**
 * Turn a bank file into rows. A row with an unreadable date or amount fails the whole file (by
 * line number), because a quietly dropped line would make the reconciliation impossible to
 * finish. Rows with no amount at all (balance lines, notes) are left out and listed in
 * noAmountLines, so the screen can say so.
 */
export function readBankCsv(text: string, mapping: CsvMapping): { rows: BankRow[]; noAmountLines: number[] } {
  const all = parseCsv(text);
  const hasHeader = mapping.hasHeader ?? true;
  if (!all.length || (hasHeader && all.length < 2)) fail("EMPTY_FILE", "the file has no lines");
  const header = hasHeader ? all[0].map(norm) : [];
  const col = (c: Column | undefined, what: string): number | undefined => {
    if (c === undefined) return undefined;
    if (typeof c === "number") {
      if (!Number.isInteger(c) || c < 0) fail("BAD_MAPPING", `${what}: column numbers start at 0`);
      return c;
    }
    const i = header.indexOf(norm(c));
    if (i < 0) fail("BAD_MAPPING", `${what}: there's no column called "${c}"`);
    return i;
  };
  const dateCol = col(mapping.date, "date")!;
  const descCols = (Array.isArray(mapping.description) ? mapping.description : [mapping.description]).map((c) => col(c, "description")!);
  const amountCol = col(mapping.amount, "amount");
  const debitCol = col(mapping.debit, "debit");
  const creditCol = col(mapping.credit, "credit");
  const checkCol = col(mapping.checkNumber, "check number");
  const idCol = col(mapping.id, "id");
  if ((amountCol === undefined) === (debitCol === undefined && creditCol === undefined)) {
    fail("BAD_MAPPING", "map either one amount column, or debit and credit columns");
  }

  const rows: BankRow[] = [];
  const seen = new Map<string, number>();
  const errors: string[] = [];
  const noAmountLines: number[] = [];
  all.slice(hasHeader ? 1 : 0).forEach((r, i) => {
    const lineNo = i + (hasHeader ? 2 : 1);
    const cell = (c: number | undefined) => (c === undefined ? "" : (r[c] ?? "").trim());
    const date = parseBankDate(cell(dateCol), mapping.dateOrder);
    let amount: number | null;
    if (amountCol !== undefined) amount = parseAmount(cell(amountCol));
    else {
      const out = parseAmount(cell(debitCol));
      const inn = parseAmount(cell(creditCol));
      amount = Number.isNaN(out) || Number.isNaN(inn) ? NaN
        : out === null && inn === null ? null
        : (inn === null ? 0 : Math.abs(inn)) - (out === null ? 0 : Math.abs(out));
    }
    if (amount === null || amount === 0) { noAmountLines.push(lineNo); return; } // balance lines and notes: nothing moved
    if (!date) { errors.push(`line ${lineNo}: "${cell(dateCol)}" isn't a date`); return; }
    if (Number.isNaN(amount)) { errors.push(`line ${lineNo}: "${cell(amountCol ?? debitCol)}${amountCol === undefined ? ` / ${cell(creditCol)}` : ""}" isn't an amount`); return; }
    if (mapping.flipSign) amount = -amount;
    const description = descCols.map(cell).filter(Boolean).join(" ").replace(/\s+/g, " ").slice(0, 500);
    const checkNumber = cell(checkCol).replace(/^0+(?=\d)/, "").slice(0, 20) || null;
    let externalId = cell(idCol);
    if (externalId) externalId = `id:${externalId}`.slice(0, 100);
    else {
      // No bank id: a fingerprint, plus how many identical lines came before it in this file,
      // so two $5 coffees on one day stay two lines, and a later file with the same days adds neither again.
      const base = createHash("sha256").update(`${date}|${amount}|${norm(description)}|${checkNumber ?? ""}`).digest("hex").slice(0, 40);
      const n = (seen.get(base) ?? 0) + 1;
      seen.set(base, n);
      externalId = `fp:${base}:${n}`;
    }
    rows.push({ date, amountCents: amount, description: description || "(no description)", checkNumber, externalId });
  });
  if (errors.length) fail("BAD_CSV", `${errors.length} line(s) couldn't be read: ${errors.slice(0, 5).join("; ")}${errors.length > 5 ? "; ..." : ""}`);
  if (!rows.length) fail("EMPTY_FILE", "the file has no money lines");
  return { rows, noAmountLines };
}
