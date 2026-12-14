// GENERATED from the accounting package (for-his-glory/accounting). Do not edit here:
// change it there, run its tests, then `node scripts/sync-to-api.mjs`.
import type { Kysely } from "kysely";
import type { AccountingDatabase } from "../db/types.js";
import { checkDate, dollars, fail, ID, text } from "../money/common.js";
import { closePeriod } from "../periods.js";
import { verifyLedger, type ChainAnchor } from "../checks/verifyLedger.js";
import { fundBalances } from "../reports/statements.js";
import { stripeBalanceCheck } from "../stripe/stripePoster.js";
import { churchDay, dayStartUtc } from "../stripe/stripeObjects.js";
import { addDays } from "../dates.js";

// Closing a month (build step 8): a short list of checks, then the books are locked through the
// month's last day so the board's report for it never changes by surprise. Only a broken ledger
// stops a close. Everything else is a warning the treasurer can read and still close with
// (acceptWarnings): a small church may not reconcile every month, and a gift stuck in B1 shouldn't
// hold the books open forever. A closed month can be reopened with a reason (periods.ts), and a
// correction for it posts on the first open day.
//
// Churches with Stripe linked also get the Stripe check: nothing waiting to post through the date,
// every paid payout on the books, and the Stripe balance agreeing with Stripe to the cent.

export type CheckStatus = "ok" | "warning" | "blocking";

export interface CloseCheck {
  key: "ledger" | "bank" | "bank_lines" | "holding" | "alerts" | "funds_below_zero" | "stripe";
  status: CheckStatus;
  title: string;
  detail: string;
}

export interface CloseReview {
  throughDate: string;
  lockedThroughDate: string | null;
  checks: CloseCheck[];
  /** False only when something blocks the close (the ledger self-check failed). */
  canClose: boolean;
  /** True when closing needs acceptWarnings. */
  hasWarnings: boolean;
}

/** Today's date where the church is. */
export function churchToday(timeZone: string, now = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** What a close through throughDate would lock, and anything the treasurer should look at first. */
export async function reviewClose(db: Kysely<AccountingDatabase>, input: { churchId: string; throughDate: string; anchors?: ChainAnchor[]; now?: Date }): Promise<CloseReview> {
  if (!ID.test(input.churchId)) fail("BAD_ID", "churchId must be an 11-character id");
  checkDate(input.throughDate, "throughDate");
  const settings = await db.selectFrom("acctSettings").selectAll().where("churchId", "=", input.churchId).executeTakeFirst();
  if (!settings?.generalFundId) fail("CHURCH_NOT_SET_UP", "church has no accounting set up");
  const through = input.throughDate;
  const checks: CloseCheck[] = [];

  const ledger = await verifyLedger(db, input.churchId, { anchors: input.anchors });
  checks.push(ledger.ok
    ? { key: "ledger", status: "ok", title: "The books check out", detail: `${plural(ledger.entriesChecked, "entry", "entries")} checked: every one balances by fund and nothing was changed` }
    : { key: "ledger", status: "blocking", title: "The books' self-check failed", detail: `${ledger.problems.slice(0, 3).join("; ")}. Nothing can be closed until this is looked into` });

  // Bank and card accounts: reconciled through the date, and bank lines all dealt with.
  const banks = await db.selectFrom("acctBankAccounts").selectAll().where("churchId", "=", input.churchId).where("active", "=", 1).orderBy("name").execute();
  if (banks.length) {
    const behind: string[] = [];
    const lines: string[] = [];
    for (const b of banks) {
      const last = await db.selectFrom("acctReconciliations").select("statementEndDate").where("bankAccountId", "=", b.id).where("status", "=", "done")
        .orderBy("statementEndDate", "desc").executeTakeFirst();
      // An account nothing has ever gone through has no statement to check: a new, empty savings account
      // shouldn't nag every month.
      const used = last ?? await db.selectFrom("acctJournalLines as l").innerJoin("acctJournalEntries as e", "e.id", "l.entryId").select("l.id")
        .where("l.churchId", "=", input.churchId).where("l.accountId", "=", b.accountId).where("e.entryDate", "<=", through).limit(1).executeTakeFirst();
      if (used && (!last || last.statementEndDate < through)) behind.push(`${b.name}: ${last ? `reconciled through ${last.statementEndDate}` : "never reconciled"}`);
      const open = await db.selectFrom("acctBankTxns as t").select((eb) => eb.fn.countAll<string>().as("n"))
        .where("t.bankAccountId", "=", b.id).where("t.txnDate", "<=", through).where("t.ignoredReason", "is", null)
        .where((eb) => eb.not(eb.exists(eb.selectFrom("acctBankMatches as m").select("m.id").whereRef("m.bankTxnId", "=", "t.id"))))
        .executeTakeFirstOrThrow();
      if (Number(open.n)) lines.push(`${b.name}: ${plural(Number(open.n), "bank line")} not matched`);
    }
    checks.push(behind.length
      ? { key: "bank", status: "warning", title: `Bank not reconciled through ${through}`, detail: behind.join("; ") }
      : { key: "bank", status: "ok", title: `Bank reconciled through ${through}`, detail: banks.map((b) => b.name).join(", ") });
    checks.push(lines.length
      ? { key: "bank_lines", status: "warning", title: "Bank lines waiting", detail: `${lines.join("; ")}. Match them, turn them into entries, or mark them ignore` }
      : { key: "bank_lines", status: "ok", title: "Every bank line is matched", detail: `through ${through}` });
  } else {
    checks.push({ key: "bank", status: "warning", title: "No bank account set up", detail: "Add the church's bank account to match and reconcile statements before closing" });
  }

  // Funds through the date: nothing waiting in the holding accounts, and no fund below zero.
  const from = settings.cutoverDate && settings.cutoverDate <= through ? settings.cutoverDate : through;
  const fb = await fundBalances(db, { churchId: input.churchId, from, to: through });
  const waiting = fb.holding.filter((h) => h.balanceCents !== 0);
  checks.push(waiting.length
    ? { key: "holding", status: "warning", title: "Gifts waiting for a fund", detail: waiting.map((h) => `${h.accountName} (${h.fundName}): ${dollars(h.balanceCents)}`).join("; ") }
    : { key: "holding", status: "ok", title: "Every gift is in a fund", detail: "nothing waiting to be sorted out" });
  const below = fb.funds.filter((f) => f.closingCents < 0);
  checks.push(below.length
    ? { key: "funds_below_zero", status: "warning", title: "A fund is below zero", detail: below.map((f) => `${f.name}: ${dollars(f.closingCents)}${f.restriction === "with_donor" ? " (restricted by donors: money was spent that it didn't have)" : ""}`).join("; ") }
    : { key: "funds_below_zero", status: "ok", title: "No fund below zero", detail: `${plural(fb.funds.length, "fund")} on ${through}` });

  const stripe = await stripeCheck(db, input.churchId, settings.timeZone, through, input.now ?? new Date());
  if (stripe) checks.push(stripe);

  const alerts = await db.selectFrom("acctAlerts").select(["kind", "message"]).where("churchId", "=", input.churchId).where("resolvedAt", "is", null).orderBy("createdAt").execute();
  checks.push(alerts.length
    ? { key: "alerts", status: "warning", title: `${plural(alerts.length, "alert")} not dealt with`, detail: alerts.slice(0, 3).map((a) => a.message).join("; ") + (alerts.length > 3 ? "; ..." : "") }
    : { key: "alerts", status: "ok", title: "No open alerts", detail: "nothing flagged for the treasurer" });

  return {
    throughDate: through,
    lockedThroughDate: settings.lockedThroughDate,
    checks,
    canClose: !checks.some((c) => c.status === "blocking"),
    hasWarnings: checks.some((c) => c.status === "warning"),
  };
}

/** The Stripe payout check, for churches with Stripe linked; null otherwise. */
async function stripeCheck(db: Kysely<AccountingDatabase>, churchId: string, timeZone: string, through: string, now: Date): Promise<CloseCheck | null> {
  const balance = await stripeBalanceCheck(db, churchId, { now });
  if (!balance) return null;
  const onOrBefore = (utc: string) => churchDay(utc, timeZone) <= through;
  const txns = (await db.selectFrom("acctStripeBalanceTxns").select(["createdAt", "problem"]).where("churchId", "=", churchId).where("status", "=", "waiting").execute())
    .filter((t) => onOrBefore(t.createdAt));
  const payouts = (await db.selectFrom("acctPayouts").select(["createdAt", "status", "stripePayoutId", "problem", "amountCents"]).where("churchId", "=", churchId)
    .where("postStatus", "=", "waiting").execute()).filter((p) => onOrBefore(p.createdAt));
  const stuck = payouts.filter((p) => p.status === "paid");
  const onTheWay = payouts.filter((p) => p.status !== "paid");
  const issues: string[] = [];
  // The daily sync must have read Stripe past the end of the day being closed.
  const sync = await db.selectFrom("acctStripeSync").select(["syncedThrough", "lastError"]).where("churchId", "=", churchId).executeTakeFirst();
  if (!sync?.syncedThrough) issues.push("Stripe hasn't been read by the daily sync yet");
  else if (sync.syncedThrough < dayStartUtc(addDays(through, 1), timeZone)) {
    issues.push(`Stripe has only been read through ${churchDay(sync.syncedThrough, timeZone)}${sync.lastError ? ` (last error: ${sync.lastError.slice(0, 200)})` : ""}`);
  }
  if (txns.length) issues.push(`${plural(txns.length, "Stripe transaction")} waiting to post (${txns[0].problem ?? "no reason saved"})`);
  if (stuck.length) issues.push(`${plural(stuck.length, "paid payout")} not on the books (${stuck[0].stripePayoutId}: ${stuck[0].problem ?? "waiting"})`);
  if (balance.feeReturnsUnmatched.length) {
    issues.push(`our fee returned on ${plural(balance.feeReturnsUnmatched.length, "charge")} doesn't match what the platform refunded (${balance.feeReturnsUnmatched[0]})`);
  }
  if (balance.stripeActualCents != null && balance.stripeReadCents != null && balance.stripeActualCents !== balance.stripeReadCents) {
    issues.push(`Stripe says the balance is ${dollars(balance.stripeActualCents)}, but the transactions read from Stripe add up to ${dollars(balance.stripeReadCents)} (compared ${churchDay(balance.stripeActualAt!, timeZone)}): something Stripe did is missing from the books`);
  }
  if (balance.differenceCents) issues.push(`the Stripe balance on the books is ${dollars(balance.ledgerCents)}, Stripe's records say ${dollars(balance.expectedCents)}`);
  const note = onTheWay.length ? `; ${plural(onTheWay.length, "payout")} on the way to the bank (${dollars(onTheWay.reduce((s, p) => s + Number(p.amountCents), 0))})` : "";
  return issues.length
    ? { key: "stripe", status: "warning", title: "Stripe isn't fully on the books", detail: issues.join("; ") + note }
    : { key: "stripe", status: "ok", title: "Stripe agrees with the books", detail: `Stripe balance ${dollars(balance.ledgerCents)}, every paid payout posted${note}` };
}

/**
 * Close the books through throughDate (normally a month's last day). Refused when the ledger's
 * self-check fails, when the date is in the future where the church is, or when there are
 * warnings the treasurer hasn't accepted.
 */
export async function closeMonth(db: Kysely<AccountingDatabase>, input: {
  churchId: string; throughDate: string; doneBy: string; acceptWarnings?: boolean; anchors?: ChainAnchor[]; now?: Date;
}) {
  const doneBy = text(input.doneBy, 100, "doneBy", true)!;
  const review = await reviewClose(db, input);
  const settings = await db.selectFrom("acctSettings").select(["timeZone", "lockedThroughDate"]).where("churchId", "=", input.churchId).executeTakeFirstOrThrow();
  if (input.throughDate >= churchToday(settings.timeZone, input.now)) fail("NOT_OVER_YET", `${input.throughDate} isn't over yet where the church is`);
  if (settings.lockedThroughDate && input.throughDate <= settings.lockedThroughDate) fail("ALREADY_CLOSED", `the books are already closed through ${settings.lockedThroughDate}`);
  if (!review.canClose) fail("CANT_CLOSE", review.checks.filter((c) => c.status === "blocking").map((c) => `${c.title}: ${c.detail}`).join("; "));
  if (review.hasWarnings && !input.acceptWarnings) {
    fail("WARNINGS", `look at these first, or close anyway: ${review.checks.filter((c) => c.status === "warning").map((c) => c.title).join("; ")}`);
  }
  const closed = await closePeriod(db, { churchId: input.churchId, throughDate: input.throughDate, doneBy });
  return { ...closed, review };
}
