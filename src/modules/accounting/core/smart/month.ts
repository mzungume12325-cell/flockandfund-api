// GENERATED from the accounting package (for-his-glory/accounting). Do not edit here:
// change it there, run its tests, then `node scripts/sync-to-api.mjs`.
import type { Kysely } from "kysely";
import type { AccountingDatabase } from "../db/types.js";
import { reviewClose, type CloseCheck } from "../close/monthClose.js";
import { dollars, fail, ID } from "../money/common.js";
import { financialPosition, fundBalances, statementOfActivities } from "../reports/statements.js";
import { shortDay } from "./detect.js";

// The month in plain words (Smart plan: month-end check and board report draft). Every figure is
// read from the ledger here, with where it comes from, and the sentences are built from those
// figures. A model may be asked to word the sentences more kindly, but it is given only these
// figures, and its wording is thrown away if it contains a number that is not one of them.

type Db = Kysely<AccountingDatabase>;

const MONTH_NAMES = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

export interface Figure {
  key: string;
  label: string;
  cents: number;
  /** As printed, e.g. "$4,210.00". */
  shown: string;
  /** Where in the books it comes from, e.g. "Statement of activities, Nov 1 to Nov 30". */
  source: string;
}

export interface Difference { accountId: string; name: string; type: "income" | "expense"; cents: number; usualCents: number; monthsCompared: number; sentence: string }

export interface MonthFacts {
  ym: string;
  monthName: string;
  year: number;
  from: string;
  to: string;
  /** True when the books are closed through the month's last day, so these figures can no longer change. */
  closed: boolean;
  lockedThroughDate: string | null;
  figures: Figure[];
  different: Difference[];
  checks: CloseCheck[];
  canClose: boolean;
  /** The month in a few plain sentences, built from the figures. */
  summary: string[];
  /** A board report in paragraphs, built from the figures: a draft for the treasurer to change. */
  draft: string[];
}

/** "$1,234.50": dollars() with thousands separators, for sentences people read. */
export function money(cents: number): string {
  const plain = dollars(Math.abs(cents)).slice(1);
  const [whole, part] = plain.split(".");
  return `${cents < 0 ? "-" : ""}$${whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",")}.${part}`;
}

function monthRange(ym: string) {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(ym)) fail("BAD_INPUT", "month is written YYYY-MM");
  const y = Number(ym.slice(0, 4)), m = Number(ym.slice(5, 7));
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return { from: `${ym}-01`, to: `${ym}-${String(last).padStart(2, "0")}`, y, m };
}
const shift = (ym: string, n: number) => new Date(Date.UTC(Number(ym.slice(0, 4)), Number(ym.slice(5, 7)) - 1 + n, 1)).toISOString().slice(0, 7);

export async function monthFacts(db: Db, input: { churchId: string; ym: string; now?: Date }): Promise<MonthFacts> {
  if (!ID.test(input.churchId)) fail("BAD_ID", "churchId must be an 11-character id");
  const { from, to, y, m } = monthRange(input.ym);
  const settings = await db.selectFrom("acctSettings").selectAll().where("churchId", "=", input.churchId).executeTakeFirst();
  if (!settings?.generalFundId) fail("CHURCH_NOT_SET_UP", "church has no accounting set up");
  const start = settings.cutoverDate ? String(settings.cutoverDate).slice(0, 10) : null;
  if (start && start > to) fail("BEFORE_CUTOVER", `the books start on ${start}`);
  const monthFrom = start && start > from ? start : from;
  const q = { churchId: input.churchId };
  const monthName = MONTH_NAMES[m - 1];
  const span = `${shortDay(monthFrom)} to ${shortDay(to)}`;

  const [activities, funds, position, review] = await Promise.all([
    statementOfActivities(db, { ...q, from: monthFrom, to }),
    fundBalances(db, { ...q, from: monthFrom, to }),
    financialPosition(db, { ...q, asOf: to }),
    reviewClose(db, { ...q, throughDate: to, now: input.now }),
  ]);

  // Up to three whole months before this one, for "what is usual".
  // Months from before the books had anything in them don't count: they would look like months of nothing.
  const firstEntry = await db.selectFrom("acctJournalEntries").select((eb) => eb.fn.min("entryDate").as("d")).where("churchId", "=", input.churchId).executeTakeFirst();
  const begins = start ?? (firstEntry?.d ? String(firstEntry.d).slice(0, 10) : null);
  const earlier: Awaited<ReturnType<typeof statementOfActivities>>[] = [];
  for (let n = 1; n <= 3; n++) {
    const r = monthRange(shift(input.ym, -n));
    if (!begins || (start ? start > r.from : begins > r.to)) break;
    earlier.push(await statementOfActivities(db, { ...q, from: r.from, to: r.to }));
  }

  const income = activities.totalRevenue.totalCents;
  const expenses = activities.totalExpenses.totalCents;
  const net = income - expenses;
  const fig = (key: string, label: string, cents: number, source: string): Figure => ({ key, label, cents, shown: money(cents), source });
  const figures: Figure[] = [
    fig("income", "Came in", income, `Statement of activities, ${span}`),
    fig("expenses", "Went out", expenses, `Statement of activities, ${span}`),
    fig("net", net >= 0 ? "Ahead for the month" : "Behind for the month", net, "Came in less went out"),
    fig("held", "In all accounts", position.totalAssetsCents, `Statement of financial position, ${shortDay(to)}`),
    ...funds.funds.filter((f) => f.active || f.closingCents).map((f) => fig(`fund:${f.fundId}`, f.name, f.closingCents, `Fund balances, ${shortDay(to)}${f.restriction === "with_donor" ? " (restricted by donors)" : ""}`)),
  ];
  if (earlier.length) {
    figures.push(fig("income_before", "Came in the month before", earlier[0].totalRevenue.totalCents, `Statement of activities, ${MONTH_NAMES[Number(earlier[0].from.slice(5, 7)) - 1]}`));
    figures.push(fig("expenses_before", "Went out the month before", earlier[0].totalExpenses.totalCents, `Statement of activities, ${MONTH_NAMES[Number(earlier[0].from.slice(5, 7)) - 1]}`));
  }

  // What looks different: a category at least $100 and 30% away from the average of the months before.
  const different: Difference[] = [];
  if (earlier.length) {
    for (const type of ["expense", "income"] as const) {
      const rows = type === "expense" ? activities.expenses : activities.revenue;
      const before = (id: string) => earlier.map((e) => (type === "expense" ? e.expenses : e.revenue).find((r) => r.accountId === id)?.totalCents ?? 0);
      const ids = new Map<string, string>(rows.map((r) => [r.accountId, r.name]));
      for (const e of earlier) for (const r of type === "expense" ? e.expenses : e.revenue) if (!ids.has(r.accountId)) ids.set(r.accountId, r.name);
      for (const [accountId, name] of ids) {
        const cents = rows.find((r) => r.accountId === accountId)?.totalCents ?? 0;
        const past = before(accountId);
        const usual = Math.round(past.reduce((s, x) => s + x, 0) / past.length);
        const gap = Math.abs(cents - usual);
        if (gap < 10_000 || gap < Math.abs(usual) * 0.3) continue;
        const months = past.length === 1 ? "the month before" : `the ${past.length} months before`;
        const sentence = usual === 0
          ? `${name} was ${money(cents)}. There was none in ${months}.`
          : cents === 0 ? `Nothing was recorded for ${name}. It averaged ${money(usual)} in ${months}.`
            : `${name} was ${money(cents)}, ${cents > usual ? "more" : "less"} than its usual ${money(usual)} (the average of ${months}).`;
        different.push({ accountId, name, type, cents, usualCents: usual, monthsCompared: past.length, sentence });
      }
    }
    different.sort((a, b) => Math.abs(b.cents - b.usualCents) - Math.abs(a.cents - a.usualCents));
  }

  const below = funds.funds.filter((f) => f.closingCents < 0);
  const summary = [
    `In ${monthName}, ${money(income)} came in and ${money(expenses)} went out, so the month ended ${money(Math.abs(net))} ${net >= 0 ? "ahead" : "behind"}.`,
    ...different.slice(0, 3).map((d) => d.sentence),
    ...below.map((f) => `${f.name} ended the month below zero, at ${money(f.closingCents)}${f.restriction === "with_donor" ? ". It is restricted by donors, so this needs putting right" : ""}.`),
    ...(different.length || below.length ? [] : earlier.length ? ["Nothing stands out against the months before."] : ["There are no earlier months in the books to compare with yet."]),
  ];

  const heldFunds = funds.funds.filter((f) => f.closingCents !== 0);
  const draft = [
    `Treasurer's report for ${monthName} ${y}`,
    `In ${monthName}, ${money(income)} came in and ${money(expenses)} went out. The month ended ${money(Math.abs(net))} ${net >= 0 ? "ahead" : "behind"}.`
      + (earlier.length ? ` The month before, ${money(earlier[0].totalRevenue.totalCents)} came in and ${money(earlier[0].totalExpenses.totalCents)} went out.` : ""),
    heldFunds.length
      ? `At the end of the month the church held ${money(position.totalAssetsCents)} in all its accounts. By fund: ${heldFunds.map((f) => `${f.name} ${money(f.closingCents)}${f.restriction === "with_donor" ? " (restricted by donors)" : ""}`).join("; ")}.`
      : `At the end of the month the church held ${money(position.totalAssetsCents)} in all its accounts.`,
    different.length ? `Worth mentioning: ${different.slice(0, 4).map((d) => d.sentence).join(" ")}` : "Nothing stands out against the months before.",
    `The books for ${monthName} are closed, so these figures will not change.`,
  ];

  const lockedThroughDate = settings.lockedThroughDate ? String(settings.lockedThroughDate).slice(0, 10) : null;
  return {
    ym: input.ym, monthName, year: y, from: monthFrom, to, closed: !!lockedThroughDate && lockedThroughDate >= to, lockedThroughDate,
    figures, different, checks: review.checks, canClose: review.canClose, summary, draft,
  };
}

/** The board report draft's facts. Refused unless the month is closed: a draft written from figures that can still change would mislead. */
export async function boardDraftFacts(db: Db, input: { churchId: string; ym: string; now?: Date }): Promise<MonthFacts> {
  const facts = await monthFacts(db, input);
  if (!facts.closed) fail("NOT_CLOSED", `${facts.monthName} isn't closed yet. Close the month first, then the report is written from figures that won't change`);
  return facts;
}

/** Every number in a piece of writing, without $ and commas: "$1,234.50 on Dec 9, up 4%" → ["1234.50", "9", "4%"]. A percentage keeps its sign, so it never passes for a day or a count. */
export function numbersIn(text: string): string[] {
  return (text.match(/\d[\d,]*(?:\.\d+)?%?/g) ?? []).map((n) => n.replace(/,/g, "").replace(/\.$/, ""));
}

/** The numbers writing about these facts may contain: each figure as printed (and without cents when they are zero), the year, and days and small counts. */
export function allowedNumbers(facts: MonthFacts): Set<string> {
  const ok = new Set<string>([String(facts.year)]);
  for (let n = 0; n <= 31; n++) ok.add(String(n));
  const add = (cents: number) => {
    const s = dollars(Math.abs(cents)).slice(1);
    ok.add(s);
    if (s.endsWith(".00")) ok.add(s.slice(0, -3));
  };
  for (const f of facts.figures) add(f.cents);
  for (const d of facts.different) { add(d.cents); add(d.usualCents); }
  for (const n of [...facts.summary, ...facts.draft].flatMap(numbersIn)) ok.add(n);
  return ok;
}

/** Numbers in the writing that are not in the books' figures for this month. Empty means every number is one of ours. */
export function strangeNumbers(text: string, facts: MonthFacts): string[] {
  const ok = allowedNumbers(facts);
  return [...new Set(numbersIn(text).filter((n) => !ok.has(n)))];
}
