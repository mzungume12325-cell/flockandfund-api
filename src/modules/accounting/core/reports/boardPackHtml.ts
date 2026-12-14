// GENERATED from the accounting package (for-his-glory/accounting). Do not edit here:
// change it there, run its tests, then `node scripts/sync-to-api.mjs`.
import type { BoardPack } from "./boardPack.js";
import type { ActivityRow, ByClass } from "./statements.js";
import type { BudgetRow } from "./budgets.js";
import { churchToday } from "../close/monthClose.js";

// The board report pack as one printable HTML document (letter size), built from the Figma design
// "Board report pack — letter, print" on the Treasurer page. The app prints it to PDF (Chrome's
// print-to-PDF), so it needs no PDF library. Page 1: summary, fund balances, bank and card accounts,
// treasurer's notes. Page 2: statement of activities and budget vs actual. Page 3: financial
// position and the board's sign-off. Long lists flow onto extra pages by themselves.
//
// Everything the church typed (names, notes) is escaped. Amounts are formatted from whole cents.

export interface BoardPackOptions {
  churchName: string;
  /** e.g. "Assemblies of God · Sparta, Illinois" */
  churchLine?: string;
  preparedBy?: string;
  /** ISO date the pack was made; defaults to today (UTC). */
  preparedOn?: string;
  notes?: string;
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const parts = (iso: string) => ({ y: Number(iso.slice(0, 4)), m: Number(iso.slice(5, 7)), d: Number(iso.slice(8, 10)) });
const shortDate = (iso: string) => { const p = parts(iso); return `${SHORT[p.m - 1]} ${p.d}`; };
const longDate = (iso: string) => { const p = parts(iso); return `${SHORT[p.m - 1]} ${p.d}, ${p.y}`; };

// The currency of the pack being drawn. boardPackHtml sets it and runs synchronously, so packs can't interleave.
let packCurrency = "USD";

/** $1,234.56 from whole cents, in the church's currency (USD by default); sign "+" adds a plus to positive amounts. */
export function money(c: number, sign = false, currency = packCurrency): string {
  const s = new Intl.NumberFormat("en-US", { style: "currency", currency, minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(Math.abs(c) / 100);
  return `${c < 0 ? "-" : sign && c > 0 ? "+" : ""}${s}`;
}

type Cell = string | { v: string; cls?: string };
function table(head: string[], rows: Cell[][], opts: { total?: Cell[][]; widths?: string[]; firstAlign?: "left" } = {}) {
  const td = (c: Cell, i: number, tag = "td") => {
    const v = typeof c === "string" ? { v: c } : c;
    const cls = [i ? "num" : "", v.cls ?? ""].filter(Boolean).join(" ");
    return `<${tag}${cls ? ` class="${cls}"` : ""}>${v.v}</${tag}>`;
  };
  const cols = opts.widths ? `<colgroup>${opts.widths.map((w) => `<col style="width:${w}">`).join("")}</colgroup>` : "";
  return `<table>${cols}<thead><tr>${head.map((h, i) => td(esc(h), i, "th")).join("")}</tr></thead><tbody>${rows.map((r) => `<tr>${r.map((c, i) => td(c, i)).join("")}</tr>`).join("")}${(opts.total ?? []).map((r) => `<tr class="total">${r.map((c, i) => td(c, i)).join("")}</tr>`).join("")}</tbody></table>`;
}

function activityTable(pack: BoardPack) {
  const m = pack.activitiesMonth, y = pack.activitiesYearToDate;
  const monthName = MONTHS[parts(pack.period.to).m - 1];
  const merge = (mr: ActivityRow[], yr: ActivityRow[]) => {
    const ids = [...new Set([...yr.map((r) => r.accountId), ...mr.map((r) => r.accountId)])];
    return ids.map((id) => {
      const a = mr.find((r) => r.accountId === id), b = yr.find((r) => r.accountId === id);
      const name = esc((a ?? b)!.name);
      return [name, money(a?.withoutDonorCents ?? 0), money(a?.withDonorCents ?? 0), money(a?.totalCents ?? 0), money(b?.totalCents ?? 0)];
    });
  };
  const line = (label: string, x: ByClass, yx: ByClass) => [label, money(x.withoutDonorCents), money(x.withDonorCents), money(x.totalCents), money(yx.totalCents)];
  const rows: Cell[][] = [...merge(m.revenue, y.revenue)];
  const body2: Cell[][] = [...merge(m.expenses, y.expenses)];
  const extra: Cell[][] = [];
  if (m.releases.withoutDonorCents || y.releases.withoutDonorCents) extra.push(line("Released from donor restrictions", m.releases, y.releases));
  if (m.otherChanges.totalCents || y.otherChanges.totalCents) extra.push(line("Opening balances and other changes", m.otherChanges, y.otherChanges));
  const head = [monthName, "No restriction", "Donor-restricted", "Total", "Year to date"];
  const widths = ["auto", "112px", "112px", "112px", "104px"];
  // Releases and opening balances sit after "Total went out" (which leaves them out), just above the change they feed.
  return table(head, rows, { widths, total: [line("Total came in", m.totalRevenue, y.totalRevenue)] })
    + table([], body2, { widths, total: [line("Total went out", m.totalExpenses, y.totalExpenses), ...extra, line("Change in net assets", m.changeInNetAssets, y.changeInNetAssets)] }).replace("<thead><tr></tr></thead>", "");
}

function budgetTable(pack: BoardPack) {
  if (!pack.hasBudget) return `<p class="muted">No budget was set for fiscal year ${pack.fiscalYear}.</p>`;
  const mon = SHORT[parts(pack.period.to).m - 1];
  const row = (r: BudgetRow): Cell[] => [esc(r.name), money(r.monthBudgetCents), money(r.monthActualCents), money(r.ytdBudgetCents), money(r.ytdActualCents),
    { v: money(r.ytdVarianceCents, true), cls: r.ytdVarianceCents > 0 ? "good" : r.ytdVarianceCents < 0 ? "bad" : "" }];
  const rows = pack.budget.rows.filter((r) => r.yearBudgetCents || r.ytdActualCents || r.monthActualCents);
  const net = (k: "monthBudgetCents" | "monthActualCents" | "ytdBudgetCents" | "ytdActualCents") => rows.reduce((s, x) => s + (x.type === "income" ? x[k] : -x[k]), 0);
  const v = net("ytdActualCents") - net("ytdBudgetCents");
  return table(["All funds", `${mon} budget`, `${mon} actual`, "YTD budget", "YTD actual", "Better / worse"], rows.map(row), {
    widths: ["auto", "88px", "88px", "100px", "100px", "92px"],
    total: [["Net", money(net("monthBudgetCents")), money(net("monthActualCents")), money(net("ytdBudgetCents")), money(net("ytdActualCents")), { v: money(v, true), cls: v > 0 ? "good" : v < 0 ? "bad" : "" }]],
  });
}

export function boardPackHtml(pack: BoardPack, opts: BoardPackOptions): string {
  const monthLabel = `${MONTHS[parts(pack.period.to).m - 1]} ${parts(pack.period.to).y}`;
  packCurrency = pack.currency;
  const preparedOn = opts.preparedOn ?? churchToday(pack.timeZone);
  const status = pack.status === "final"
    ? `<span class="pill final">Final · books closed through ${shortDate(pack.lockedThroughDate!)}</span>`
    : `<span class="pill draft">Draft · ${shortDate(pack.period.to)} isn't closed yet, so these numbers can still change</span>`;
  const header = (sub: string) => `<header><div><h1>${esc(opts.churchName)}</h1><p class="sub">${sub}</p></div>${status}</header><hr>`;
  const fm = pack.fundsMonth;
  const cashCents = pack.banks.filter((b) => !b.isCard).reduce((s, b) => s + b.bookBalanceCents, 0);
  const owedAll = pack.position.liabilities.reduce((s, l) => s + l.balanceCents, 0);
  const tile = (label: string, value: string, note: string) => `<div class="tile"><div class="label">${label}</div><div class="value">${value}</div><div class="note">${note}</div></div>`;
  const monthShort = MONTHS[parts(pack.period.to).m - 1];

  const fundRows: Cell[][] = fm.funds.map((f) => [
    esc(f.name) + (f.restriction === "with_donor" ? " (restricted)" : f.boardDesignated ? " (board)" : ""),
    money(f.openingCents), { v: money(f.incomeCents, true), cls: f.incomeCents ? "good" : "" }, money(-f.expenseCents),
    money(f.transfersCents + f.releasesCents + f.otherCents), money(f.closingCents),
  ]);
  const ft = fm.totals;
  const holding = fm.holding.filter((h) => h.balanceCents)
    .map((h) => `<p class="warn">${esc(h.accountName)} (${esc(h.fundName)}): ${money(h.balanceCents)} still waiting to be sorted into a fund.</p>`).join("");

  const bankRows: Cell[][] = pack.banks.map((b) => {
    const rec = b.reconciledThroughMonth
      ? { v: `✓ Through ${shortDate(b.lastReconciled!.statementEndDate)}, to the cent`, cls: "good" }
      : b.lastReconciled ? { v: `Last reconciled through ${shortDate(b.lastReconciled.statementEndDate)}`, cls: "bad" } : { v: "Not reconciled yet", cls: "bad" };
    return [esc(b.name) + (b.last4 ? ` ••${esc(b.last4)}` : "") + (b.isCard ? " (owed)" : ""), money(b.bookBalanceCents),
      b.unmatchedLines ? { v: `${rec.v} · ${b.unmatchedLines} bank line${b.unmatchedLines === 1 ? "" : "s"} unmatched`, cls: "bad" } : rec];
  });

  const p = pack.position;
  const posRows: Cell[][] = [
    ...p.assets.map((a): Cell[] => [esc(a.name), money(a.balanceCents)]),
    ...p.liabilities.map((l): Cell[] => [esc(l.name) + " (owed)", money(l.balanceCents)]),
    ["Net assets without donor restriction" + (p.netAssets.withoutDonor.boardDesignatedCents ? ` (${money(p.netAssets.withoutDonor.boardDesignatedCents)} set aside by the board)` : ""), money(p.netAssets.withoutDonor.totalCents)],
    ["Net assets with donor restriction", money(p.netAssets.withDonorCents)],
  ];

  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><title>${esc(opts.churchName)} board report, ${monthLabel}</title>
<style>
@page { size: letter; margin: 0; }
:root { --fhg-text: #1C1B19; --fhg-text-2: #6B675F; --fhg-brand: #2B4C7E; --fhg-border: #E3DED4; --fhg-border-strong: #B9B2A5;
  --fhg-subtle: #F3F1EC; --fhg-success: #2F6B3A; --fhg-success-bg: #E6F2E8; --fhg-danger: #B3261E; --fhg-accent-bg: #FBF0DC; --fhg-draft-bg: #FBF0DC; --fhg-draft: #8A5A00; }
* { box-sizing: border-box; }
body { margin: 0; font-family: Inter, "Segoe UI", Arial, sans-serif; font-size: 11.5pt; color: var(--fhg-text); -webkit-print-color-adjust: exact; print-color-adjust: exact; }
.page { width: 8.5in; min-height: 11in; padding: 0.58in 0.67in; display: flex; flex-direction: column; gap: 18px; break-after: page; }
.page:last-child { break-after: auto; }
header { display: flex; justify-content: space-between; align-items: flex-end; gap: 16px; }
h1 { font-family: "Source Serif 4", Georgia, serif; font-weight: 600; font-size: 21pt; color: var(--fhg-brand); margin: 0 0 4px; }
h2 { font-size: 12pt; font-weight: 600; margin: 0 0 6px; }
.sub, .muted, .foot { color: var(--fhg-text-2); }
.sub { margin: 0; }
hr { border: 0; border-top: 1px solid var(--fhg-border-strong); margin: 0; }
.pill { padding: 5px 12px; border-radius: 999px; font-size: 9.5pt; font-weight: 500; white-space: nowrap; }
.pill.final { background: var(--fhg-success-bg); color: var(--fhg-success); }
.pill.draft { background: var(--fhg-draft-bg); color: var(--fhg-draft); white-space: normal; max-width: 3in; }
.tiles { display: grid; grid-template-columns: repeat(4, 1fr); gap: 12px; }
.tile { background: var(--fhg-subtle); border-radius: 10px; padding: 10px 14px; }
.tile .label { font-size: 8.5pt; font-weight: 600; letter-spacing: .06em; text-transform: uppercase; color: var(--fhg-text-2); }
.tile .value { font-size: 15pt; font-weight: 600; margin: 3px 0; }
.tile .note { font-size: 9.5pt; color: var(--fhg-text-2); }
section { break-inside: avoid; }
table { width: 100%; border-collapse: collapse; table-layout: fixed; }
th { font-size: 8.5pt; font-weight: 600; letter-spacing: .06em; text-transform: uppercase; color: var(--fhg-text-2); text-align: left; padding: 3px 0 6px; border-bottom: 1px solid var(--fhg-border); }
td { padding: 6px 0; border-bottom: 1px solid var(--fhg-border); vertical-align: top; }
th + th, td + td { padding-left: 12px; }
.num { text-align: right; font-variant-numeric: tabular-nums; }
tr.total td { font-weight: 600; border-bottom: 0; border-top: 1px solid var(--fhg-border-strong); }
.good { color: var(--fhg-success); }
.bad, .warn { color: var(--fhg-danger); }
td.good, td.bad { text-align: right; }
.bank td:last-child, .bank th:last-child { text-align: left; }
.notes { background: var(--fhg-accent-bg); border-radius: 10px; padding: 12px 16px; }
.notes p { margin: 4px 0 0; white-space: pre-wrap; }
.signatures { display: grid; grid-template-columns: repeat(3, 1fr); gap: 32px; padding-top: 40px; }
.signatures div { border-top: 1px solid var(--fhg-border-strong); padding-top: 6px; font-size: 9.5pt; color: var(--fhg-text-2); }
.grow { flex: 1; }
.foot { font-size: 9pt; }
</style></head><body>

<div class="page">
${header(`Board report for ${monthLabel}${opts.churchLine ? ` · ${esc(opts.churchLine)}` : ""}`)}
<div class="tiles">
${tile("Cash in the bank", money(cashCents), "Bank and savings accounts")}
${tile("In all funds", money(ft.closingCents), owedAll ? `After ${money(owedAll)} the church owes` : "What every fund holds")}
${tile("Came in", money(ft.incomeCents), `${monthShort}, all funds`)}
${tile("Went out", money(ft.expenseCents), `${monthShort}, all funds`)}
</div>
<section><h2>Fund balances</h2>
${table(["Fund", shortDate(fm.from), "Came in", "Went out", "Moved", shortDate(fm.to)], fundRows, {
    widths: ["auto", "96px", "96px", "96px", "72px", "100px"],
    total: [["All funds", money(ft.openingCents), money(ft.incomeCents, true), money(-ft.expenseCents), money(ft.transfersCents + ft.releasesCents + ft.otherCents), money(ft.closingCents)]],
  })}${holding}</section>
${pack.banks.length ? `<section class="bank"><h2>Bank and card accounts</h2>${table(["Account", `${shortDate(pack.period.to)} balance`, "Reconciled"], bankRows, { widths: ["auto", "120px", "250px"] })}</section>` : ""}
${opts.notes ? `<section class="notes"><h2>Treasurer's notes</h2><p>${esc(opts.notes)}</p></section>` : ""}
<div class="grow"></div>
<p class="foot">Prepared ${longDate(preparedOn)}${opts.preparedBy ? ` by ${esc(opts.preparedBy)}` : ""} · ${pack.status === "final" ? "Final" : "Draft"}</p>
</div>

<div class="page">
${header(`${monthLabel} and the year to date (${shortDate(pack.yearToDate.from)} to ${shortDate(pack.yearToDate.to)})`)}
<section><h2>Statement of activities</h2>${activityTable(pack)}</section>
<section><h2>Budget vs actual</h2>${budgetTable(pack)}</section>
<div class="grow"></div>
<p class="foot">Year to date runs from the first day of fiscal year ${pack.fiscalYear}${pack.yearToDate.from !== pack.budget.yearToDate.from ? ` (or the day the books moved over, ${longDate(pack.yearToDate.from)})` : ""}.</p>
</div>

<div class="page">
${header(`Balances on ${longDate(pack.period.to)}, and the board's sign-off`)}
<section><h2>Financial position on ${shortDate(pack.period.to)}</h2>${table(["", "Amount"], posRows, { widths: ["auto", "140px"], total: [["Total net assets", money(p.netAssets.totalCents)]] })}</section>
<section><h2>How these numbers were checked</h2>
<p>Every fund balances on its own and every number is a sum of the church's ledger lines.
${pack.status === "final" ? `${esc(monthLabel)} is locked: no ledger entry dated in it can change without a logged reopening. Budget figures and bank status are as of the day this was prepared.` : "This month isn't closed yet, so these numbers can still change."}
${pack.banks.length ? (pack.banks.every((b) => b.reconciledThroughMonth) ? " Every bank and card account is reconciled to its statement." : " Not every bank or card account is reconciled through the month yet.") : ""}</p>
<div class="signatures"><div>Treasurer</div><div>Board chair</div><div>Date approved</div></div></section>
<div class="grow"></div>
<p class="foot">The treasurer can show the ledger lines behind any number in this report.</p>
</div>
</body></html>`;
}
