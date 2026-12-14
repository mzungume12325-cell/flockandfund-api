// GENERATED from the accounting package (for-his-glory/accounting). Do not edit here:
// change it there, run its tests, then `node scripts/sync-to-api.mjs`.
import { sql, type Kysely, type Transaction } from "kysely";
import type { AccountingDatabase } from "../db/types.js";
import { LedgerError } from "../errors.js";
import { newId } from "../ids.js";
import { nowUtc } from "../dates.js";
import { JOURNAL_COUNTER, postEntryInTransaction, reverseEntryInTransaction } from "../posting/PostingService.js";
import { resolvePaymentMethodAccount } from "../setup/paymentMethods.js";
import { desiredGift, NOTHING_HASH, type DesiredGift, type GiftContext } from "./giftLines.js";
import type { GivingSource } from "./givingSource.js";
import { dollars } from "../money/common.js";

// The gift poster ("Gifts from B1" in docs/fund-accounting-data-model.md).
//
// B1's hooks and the sweeps only put donation ids on acctPostingQueue. runQueue takes each id,
// locks that gift's acctPostedSources row, reads the gift fresh from B1, and decides:
//   - B1's facts about the gift (amount, date, splits, method, status) are what they were last
//     time: nothing to do. Changing the church's setup later (switching a fund off, pointing a
//     payment method at another account) never moves gifts already on the books.
//     The one exception: a gift that went to "Gifts needing attention" is posted again once the
//     setup fix (linking its fund, mapping its method) changes where it would go.
//   - Otherwise: reverse the last entry and post the new one in one transaction, with the
//     idempotency key gift:<donationId>:<version>, version only going up (A -> B -> A works).
// A gift B1 confirms is gone gets its entry reversed, but at most MAX_REMOVALS_PER_HOUR per
// church: past that the poster stops removing and raises an alert, and removes nothing more for
// that church until someone resolves the alert, so a database hiccup can never wipe out a
// church's giving. The count is kept in the database and checked under the church's journal
// lock, so it holds however many workers run. (Gifts that change or are added keep posting.)
//
// A cash or check gift that is already in a standing deposit can still be edited in B1. The bank
// keeps what was deposited, and Undeposited funds is left holding the difference for that gift
// (its lines carry the donationId). If only the split between funds changed, the poster moves
// the money between funds inside the deposit's bank account, in the same transaction. If the
// amount changed or the gift was deleted, the money in the bank no longer matches, so it raises
// a "deposited_gift_changed" alert for the treasurer instead.

export const MAX_REMOVALS_PER_HOUR = 20;
export const HOOK_DELAY_MS = 10_000; // B1Admin saves a gift and its splits in separate requests
const ALERT_AFTER_ATTEMPTS = 5;
const POSTED_BY = "gift poster";
const REMOVAL_ALERT = "gift_removal_limit";
export const DEPOSIT_ALERT = "deposited_gift_changed";

export type GiftAction = "unchanged" | "posted" | "reposted" | "removed" | "blocked" | "skipped";

export interface GiftResult {
  action: GiftAction;
  entryId: string | null;
  version: number;
  problem: string | null;
  /** Why nothing posted when that is expected (e.g. covered by the opening balances); not stored. */
  note?: string;
  /** Set when the gift was already deposited: its fund split was corrected in the bank, or an alert was raised. */
  deposit?: "adjusted" | "alert";
}

function utcIn(ms: number, from = new Date()): string {
  return new Date(from.getTime() + ms).toISOString().replace("T", " ").slice(0, 23);
}

async function giftContext(trx: Transaction<AccountingDatabase>, churchId: string, method: string | null): Promise<GiftContext> {
  const settings = await trx.selectFrom("acctSettings").select(["currency", "generalFundId", "cutoverDate"]).where("churchId", "=", churchId).executeTakeFirst();
  if (!settings?.generalFundId) throw new LedgerError("CHURCH_NOT_SET_UP", `church ${churchId} has no accounting set up`);
  const funds = await trx.selectFrom("acctFunds").select(["id", "givingFundId", "active"])
    .where("churchId", "=", churchId).where("givingFundId", "is not", null).execute();
  const roles = await trx.selectFrom("acctAccounts").select(["id", "systemRole"]).where("churchId", "=", churchId)
    .where("systemRole", "in", ["contributions_default", "donor_covered_fees_income", "gifts_needing_attention", "stripe_balance"]).execute();
  const role = (r: string) => {
    const a = roles.find((x) => x.systemRole === r);
    if (!a) throw new LedgerError("CHURCH_NOT_SET_UP", `church ${churchId} has no ${r} account`);
    return a.id;
  };
  return {
    churchCurrency: settings.currency,
    cutoverDate: settings.cutoverDate,
    generalFundId: settings.generalFundId,
    funds: new Map(funds.map((f) => [f.givingFundId!, { id: f.id, active: !!Number(f.active) }])),
    methodAccount: await resolvePaymentMethodAccount(trx, churchId, method),
    accounts: {
      contributions: role("contributions_default"), coveredFees: role("donor_covered_fees_income"),
      attention: role("gifts_needing_attention"), stripe: role("stripe_balance"),
    },
  };
}

/** Is removing one more gift for this church allowed right now? Call with the church's journal counter locked. */
async function removalAllowed(trx: Transaction<AccountingDatabase>, churchId: string): Promise<boolean> {
  const alerts = await trx.selectFrom("acctAlerts").select(["resolvedAt"])
    .where("churchId", "=", churchId).where("kind", "=", REMOVAL_ALERT).forShare().execute();
  if (alerts.some((a) => a.resolvedAt === null)) return false;
  const lastResolved = alerts.map((a) => a.resolvedAt!).sort().pop() ?? "";
  const hourAgo = utcIn(-60 * 60_000);
  const since = lastResolved > hourAgo ? lastResolved : hourAgo;
  const row = await trx.selectFrom("acctPostedSources").select((eb) => eb.fn.countAll<string>().as("n"))
    .where("churchId", "=", churchId).where("removedAt", ">", since).forShare().executeTakeFirst();
  return Number(row?.n ?? 0) < MAX_REMOVALS_PER_HOUR;
}

async function hasAccounting(db: Kysely<AccountingDatabase>, churchId: string) {
  return !!(await db.selectFrom("acctSettings").select("churchId").where("churchId", "=", churchId).executeTakeFirst());
}

/**
 * Bring one gift's ledger entry in line with B1. Safe to run any number of times, and at the
 * same time as another run for the same gift (the second waits on the row lock, then finds
 * nothing to do). Throws when B1 can't be read; the queue retries.
 */
export async function processDonation(
  db: Kysely<AccountingDatabase>, source: GivingSource, churchId: string, donationId: string,
  opts: { postedBy?: string } = {},
): Promise<GiftResult> {
  const postedBy = opts.postedBy ?? POSTED_BY;
  // Churches that haven't switched accounting on: nothing to post, nothing to keep.
  if (!(await hasAccounting(db, churchId))) return { action: "skipped", entryId: null, version: 0, problem: null };
  // Make sure the row exists first, in its own statement: inserting it inside the locking
  // transaction lets two runs for a new gift deadlock on MySQL's gap locks.
  await db.insertInto("acctPostedSources").ignore().values({
    churchId, sourceType: "gift", sourceId: donationId, version: 0, lastPostedHash: null, lastLinesHash: null,
    removedAt: null, lastEntryId: null, problem: null, updatedAt: nowUtc(),
  }).execute();
  return db.transaction().execute(async (trx) => {
    const state = await trx.selectFrom("acctPostedSources").selectAll()
      .where("churchId", "=", churchId).where("sourceType", "=", "gift").where("sourceId", "=", donationId).forUpdate().executeTakeFirstOrThrow();

    // Read B1 only after taking the gift's lock, so the run that posts last also read last.
    const loaded = await source.loadDonation(churchId, donationId);
    if (loaded.found && (loaded.donation.churchId !== churchId || loaded.donation.id !== donationId)) {
      throw new LedgerError("WRONG_GIFT", `Giving returned a different gift for ${churchId}/${donationId}`);
    }

    // Then the church's journal lock, before reading anything else from this database: every
    // read below sees what other postings have committed (MySQL fixes a transaction's view at
    // its first plain read), and the removal count can't be raced by another worker.
    await trx.selectFrom("acctCounters").select("value")
      .where("churchId", "=", churchId).where("name", "=", JOURNAL_COUNTER).forUpdate().executeTakeFirst();

    const desired: DesiredGift = loaded.found
      ? desiredGift(loaded.donation, await giftContext(trx, churchId, loaded.donation.method))
      : { lines: [], date: "", memo: "", problem: null, factsHash: NOTHING_HASH, linesHash: NOTHING_HASH };

    const sameFacts = desired.factsHash === (state.lastPostedHash ?? NOTHING_HASH);
    const sameLines = desired.linesHash === (state.lastLinesHash ?? NOTHING_HASH);
    if (sameFacts && (state.problem === null || sameLines)) {
      if (state.problem !== null && desired.problem !== state.problem) {
        await trx.updateTable("acctPostedSources").set({ problem: desired.problem, updatedAt: nowUtc() })
          .where("churchId", "=", churchId).where("sourceType", "=", "gift").where("sourceId", "=", donationId).execute();
      }
      return { action: "unchanged", entryId: state.lastEntryId, version: state.version, problem: state.problem === null ? null : desired.problem, ...(desired.note ? { note: desired.note } : {}) };
    }

    const removal = !desired.lines.length && !!state.lastEntryId;
    if (removal && !(await removalAllowed(trx, churchId))) {
      return { action: "blocked", entryId: state.lastEntryId, version: state.version, problem: state.problem };
    }

    if (state.lastEntryId) {
      // A treasurer may already have reversed it by hand; then there's nothing to undo.
      const reversed = await trx.selectFrom("acctJournalEntries").select("id")
        .where("reversesEntryId", "=", state.lastEntryId).forShare().executeTakeFirst();
      if (!reversed) {
        await reverseEntryInTransaction(trx, {
          churchId, entryId: state.lastEntryId, postedBy,
          memo: loaded.found ? "Gift changed in giving" : "Gift deleted in giving",
          idempotencyKey: `reversal:${state.lastEntryId}`,
        });
      }
    }

    const version = state.version + 1;
    let entryId: string | null = null;
    if (desired.lines.length) {
      const posted = await postEntryInTransaction(trx, {
        churchId, entryDate: desired.date, ifLocked: "first_open_day",
        sourceType: "gift", sourceId: donationId, sourceVersion: version,
        idempotencyKey: `gift:${donationId}:${version}`, postedBy, memo: desired.memo, lines: desired.lines,
      });
      entryId = posted.entry.id;
    }
    await trx.updateTable("acctPostedSources").set({
      version, lastPostedHash: desired.factsHash, lastLinesHash: desired.linesHash, lastEntryId: entryId,
      problem: desired.problem, updatedAt: nowUtc(), ...(removal ? { removedAt: nowUtc() } : {}),
    }).where("churchId", "=", churchId).where("sourceType", "=", "gift").where("sourceId", "=", donationId).execute();

    const deposit = await settleDepositedGift(trx, { churchId, donationId, version, giftDate: desired.date, deleted: !loaded.found, postedBy });
    const action: GiftAction = removal ? "removed" : entryId && state.lastEntryId ? "reposted" : entryId ? "posted" : "unchanged";
    return { action, entryId, version, problem: desired.problem, ...(desired.note ? { note: desired.note } : {}), ...(deposit ? { deposit } : {}) };
  });
}

/** See the note at the top: a deposited gift changed in B1. Runs under the gift's and the church's locks. */
async function settleDepositedGift(
  trx: Transaction<AccountingDatabase>,
  input: { churchId: string; donationId: string; version: number; giftDate: string; deleted: boolean; postedBy: string },
): Promise<"adjusted" | "alert" | null> {
  const { churchId, donationId } = input;
  const dep = await trx.selectFrom("acctDepositedGifts as g").innerJoin("acctDeposits as d", "d.id", "g.depositId")
    .select(["d.id", "d.bankAccountId", "d.depositedOn"])
    .where("g.churchId", "=", churchId).where("g.activeDonationId", "=", donationId).forShare().executeTakeFirst();
  if (!dep) return null;
  const undeposited = await trx.selectFrom("acctAccounts").select("id").where("churchId", "=", churchId).where("systemRole", "=", "undeposited_funds").executeTakeFirst();
  if (!undeposited) throw new LedgerError("CHURCH_NOT_SET_UP", `church ${churchId} has no undeposited_funds account`);
  const held = (await trx.selectFrom("acctJournalLines").select(["fundId", (eb) => eb.fn.sum<string>("amountCents").as("s")])
    .where("churchId", "=", churchId).where("accountId", "=", undeposited.id).where("donationId", "=", donationId)
    .groupBy("fundId").orderBy("fundId").execute())
    .map((r) => ({ fundId: r.fundId, cents: BigInt(r.s) })).filter((h) => h.cents !== 0n);
  const thisGift = `Gift ${donationId} `;
  if (!held.length) {
    // Nothing left waiting (e.g. B1 put the gift back the way it was): close its open alerts.
    await trx.updateTable("acctAlerts").set({ resolvedAt: nowUtc(), resolvedBy: input.postedBy })
      .where("churchId", "=", churchId).where("kind", "=", DEPOSIT_ALERT).where("resolvedAt", "is", null)
      .where("message", "like", `${thisGift}%`).execute();
    return null;
  }
  const total = held.reduce((t, h) => t + h.cents, 0n);

  // Moving money between funds inside the bank is only safe when nothing else has happened to
  // those funds' share of it: the bank account and funds are still switched on, and no
  // donor-restricted fund involved has released money since the deposit (the gift's old fund
  // may already have handed it to General, which would count it twice).
  let blocker: string | null = null;
  if (total === 0n && !input.deleted) {
    const bank = await trx.selectFrom("acctAccounts").select(["name", "active"]).where("id", "=", dep.bankAccountId).executeTakeFirst();
    const funds = await trx.selectFrom("acctFunds").select(["id", "name", "active", "restriction"])
      .where("churchId", "=", churchId).where("id", "in", held.map((h) => h.fundId)).execute();
    const off = funds.find((f) => !Number(f.active));
    if (!bank || !Number(bank.active)) blocker = `the bank account ${bank?.name ?? ""} is switched off`;
    else if (off || funds.length !== held.length) blocker = `the fund ${off?.name ?? ""} is switched off`;
    else {
      const restricted = funds.filter((f) => f.restriction === "with_donor").map((f) => f.id);
      const released = restricted.length ? await trx.selectFrom("acctReleases").select("fundId")
        .where("churchId", "=", churchId).where("fundId", "in", restricted).where("voidEntryId", "is", null)
        .where("releasedOn", ">=", dep.depositedOn).forShare().executeTakeFirst() : undefined;
      if (released) blocker = `${funds.find((f) => f.id === released.fundId)!.name} has released money to General since the deposit`;
    }
  }

  if (total === 0n && !input.deleted && !blocker) {
    const date = input.giftDate > dep.depositedOn ? input.giftDate : dep.depositedOn;
    await postEntryInTransaction(trx, {
      churchId, entryDate: date, ifLocked: "first_open_day", sourceType: "deposit_adjust", sourceId: dep.id, sourceVersion: input.version,
      idempotencyKey: `deposit_adjust:${donationId}:${input.version}`, postedBy: input.postedBy,
      memo: `Gift ${donationId}: funds changed in giving after it was deposited`,
      lines: held.flatMap((h) => [
        { accountId: undeposited.id, fundId: h.fundId, amountCents: -Number(h.cents), donationId },
        { accountId: dep.bankAccountId, fundId: h.fundId, amountCents: Number(h.cents), donationId },
      ]),
    });
    return "adjusted";
  }

  const diff = dollars(total < 0n ? -total : total);
  const message = blocker
    ? `Gift ${donationId} was moved to other funds in giving after it was deposited on ${dep.depositedOn}, but the money couldn't be moved inside the bank because ${blocker}. Undeposited funds shows the change by fund until it's corrected by hand.`
    : input.deleted
    ? `Gift ${donationId} was deleted in giving after it was deposited on ${dep.depositedOn}. The bank still has the money, so Undeposited funds shows ${diff} less. Put the gift back in giving, or record what happened to the money.`
    : `Gift ${donationId} was changed in giving after it was deposited on ${dep.depositedOn}: it is now ${diff} ${total > 0n ? "more" : "less"} than what went to the bank, so Undeposited funds shows the difference. Correct the gift in giving, or record the difference.`;
  const open = await trx.selectFrom("acctAlerts").select("id").where("churchId", "=", churchId).where("kind", "=", DEPOSIT_ALERT)
    .where("message", "=", message).where("resolvedAt", "is", null).executeTakeFirst();
  if (!open) {
    await trx.insertInto("acctAlerts").values({ id: newId(), churchId, kind: DEPOSIT_ALERT, message: message.slice(0, 1000), createdAt: nowUtc(), resolvedAt: null, resolvedBy: null }).execute();
  }
  return "alert";
}

/**
 * What B1's hooks call: queue gifts to post a few seconds from now. Saving again pushes it back.
 * Churches that haven't switched accounting on are ignored.
 */
export async function enqueueDonations(db: Kysely<AccountingDatabase>, churchId: string, donationIds: string[], opts: { delayMs?: number } = {}) {
  const ids = [...new Set(donationIds)];
  if (!ids.length || !(await hasAccounting(db, churchId))) return;
  const queuedAt = nowUtc();
  const notBefore = utcIn(opts.delayMs ?? HOOK_DELAY_MS);
  // attempts is kept, so a sweep re-queuing a failing gift doesn't hide the "keeps failing" alert.
  await db.insertInto("acctPostingQueue")
    .values(ids.map((donationId) => ({ churchId, donationId, queuedAt, notBefore, attempts: 0, lastError: null as string | null })))
    .onDuplicateKeyUpdate({ queuedAt: sql`VALUES(queuedAt)`, notBefore: sql`GREATEST(notBefore, VALUES(notBefore))` })
    .execute();
}

async function raiseAlert(db: Kysely<AccountingDatabase>, churchId: string, kind: string, message: string) {
  const open = await db.selectFrom("acctAlerts").select("id").where("churchId", "=", churchId).where("kind", "=", kind).where("resolvedAt", "is", null).executeTakeFirst();
  if (open) return;
  await db.insertInto("acctAlerts").values({ id: newId(), churchId, kind, message: message.slice(0, 1000), createdAt: nowUtc(), resolvedAt: null, resolvedBy: null }).execute();
}

export interface QueueRunSummary {
  done: number;
  failed: number;
  blocked: number;
  results: { churchId: string; donationId: string; action: GiftAction | "error"; error?: string }[];
}

/** Post every gift whose wait is over. Run it every few seconds from one or more workers. */
export async function runQueue(db: Kysely<AccountingDatabase>, source: GivingSource, opts: { limit?: number; now?: Date; churchId?: string } = {}): Promise<QueueRunSummary> {
  const now = opts.now ?? new Date();
  // With churchId, only that church's gifts: a treasurer's refresh must not run another church's queue.
  let q = db.selectFrom("acctPostingQueue").selectAll().where("notBefore", "<=", utcIn(0, now));
  if (opts.churchId) q = q.where("churchId", "=", opts.churchId);
  const due = await q.orderBy("notBefore").limit(opts.limit ?? 200).execute();
  const summary: QueueRunSummary = { done: 0, failed: 0, blocked: 0, results: [] };

  for (const q of due) {
    // Updates to this row only apply if nobody queued the gift again meanwhile (a fresh save
    // keeps its own, shorter wait).
    const sameRow = () => db.updateTable("acctPostingQueue")
      .where("churchId", "=", q.churchId).where("donationId", "=", q.donationId).where("queuedAt", "=", q.queuedAt);
    try {
      const r = await processDonation(db, source, q.churchId, q.donationId);
      if (r.action === "blocked") {
        summary.blocked++;
        await sameRow().set({ notBefore: utcIn(60 * 60_000, now) }).execute();
        await raiseAlert(db, q.churchId, REMOVAL_ALERT,
          `More than ${MAX_REMOVALS_PER_HOUR} gifts disappeared from giving within an hour, so the rest were not removed from the books. Check that the giving database is healthy, then resolve this alert to let removals continue.`);
      } else {
        summary.done++;
        await db.deleteFrom("acctPostingQueue").where("churchId", "=", q.churchId).where("donationId", "=", q.donationId)
          .where("queuedAt", "=", q.queuedAt).execute();
      }
      summary.results.push({ churchId: q.churchId, donationId: q.donationId, action: r.action });
    } catch (err) {
      summary.failed++;
      const attempts = q.attempts + 1;
      const message = String(err instanceof Error ? err.message : err).slice(0, 500);
      const wait = Math.min(60 * 60_000, 30_000 * 2 ** (attempts - 1));
      const updated = await sameRow().set({ attempts, lastError: message, notBefore: utcIn(wait, now) }).executeTakeFirst();
      if (!Number(updated.numUpdatedRows)) {
        // Re-queued while it ran: keep the new wait but still count the failure.
        await db.updateTable("acctPostingQueue").set({ attempts, lastError: message })
          .where("churchId", "=", q.churchId).where("donationId", "=", q.donationId).execute();
      }
      if (attempts >= ALERT_AFTER_ATTEMPTS) {
        await raiseAlert(db, q.churchId, "gift_keeps_failing", `Gift ${q.donationId} has failed to post ${attempts} times: ${message}`);
      }
      summary.results.push({ churchId: q.churchId, donationId: q.donationId, action: "error", error: message });
    }
  }
  return summary;
}

/** Whether removals are paused for a church (its removal-limit alert is open). */
export async function removalsPaused(db: Kysely<AccountingDatabase>, churchId: string): Promise<boolean> {
  return !!(await db.selectFrom("acctAlerts").select("id").where("churchId", "=", churchId)
    .where("kind", "=", REMOVAL_ALERT).where("resolvedAt", "is", null).executeTakeFirst());
}

export async function resolveAlert(db: Kysely<AccountingDatabase>, input: { churchId: string; alertId: string; resolvedBy: string }) {
  await db.updateTable("acctAlerts").set({ resolvedAt: nowUtc(), resolvedBy: input.resolvedBy.slice(0, 100) })
    .where("churchId", "=", input.churchId).where("id", "=", input.alertId).where("resolvedAt", "is", null).execute();
}

/** Every 15 minutes: queue gifts entered recently (catches anything a hook missed). */
export async function sweepRecent(db: Kysely<AccountingDatabase>, source: GivingSource, churchId: string, sinceUtc: string) {
  const ids = await source.listRecentDonationIds(churchId, sinceUtc);
  await enqueueDonations(db, churchId, ids, { delayMs: 0 });
  return ids.length;
}

/** Nightly: queue every gift in B1 plus every gift the ledger holds, so edits and deletions a hook missed are caught. */
export async function sweepAll(db: Kysely<AccountingDatabase>, source: GivingSource, churchId: string) {
  const inB1 = await source.listAllDonationIds(churchId);
  const inLedger = (await db.selectFrom("acctPostedSources").select("sourceId")
    .where("churchId", "=", churchId).where("sourceType", "=", "gift").where("lastEntryId", "is not", null).execute()).map((r) => r.sourceId);
  const ids = [...new Set([...inB1, ...inLedger])];
  for (let i = 0; i < ids.length; i += 500) await enqueueDonations(db, churchId, ids.slice(i, i + 500), { delayMs: 0 });
  return ids.length;
}
