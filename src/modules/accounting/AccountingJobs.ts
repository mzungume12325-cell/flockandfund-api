import { accountingDb, givingDb } from "./AccountingDb.js";
import { B1GivingSource } from "./B1GivingSource.js";
import { churchesWithAccounting } from "./AccountingService.js";
import { safeError } from "./AccountingRouter.js";
import { runQueue, sweepAll, sweepRecent } from "./core/gifts/giftPoster.js";
import { releaseDueFunds } from "./core/money/transfers.js";
import { churchToday } from "./core/close/monthClose.js";
import { checkLedgerAndAlert } from "./core/checks/nightlyCheck.js";
import { listenForStripeEvents, nightlyStripeSync } from "./AccountingStripe.js";

// Keeps the books in step with B1's gifts without touching B1's own giving code: instead of
// hooks on every place B1 saves a gift, the poster looks for new gifts every two minutes and
// re-checks every gift once a night (which is how an edit or a deletion reaches the books).
// The treasurer's screens also ask for a refresh when they open, so they never wait on this.

const TWO_MINUTES = 2 * 60_000;
const ONE_DAY = 24 * 60 * 60_000;
const ONE_HOUR = 60 * 60_000;
/** 09:00 UTC is 3 or 4 in the morning in the central United States. */
const NIGHTLY_HOUR_UTC = 9;
let busy = false;

async function guarded(label: string, fn: () => Promise<void>) {
  if (busy) return;
  busy = true;
  try { await fn(); } catch (err) { console.error(`[accounting] ${label} failed:`, safeError(err)); } finally { busy = false; }
}

export async function postRecentGifts() {
  const db = accountingDb();
  const giving = givingDb();
  if (!db || !giving) return;
  const source = new B1GivingSource(giving, db);
  const since = new Date(Date.now() - 2 * ONE_DAY).toISOString();
  for (const churchId of await churchesWithAccounting(db)) await sweepRecent(db, source, churchId, since);
  await runQueue(db, source);
}

export async function nightly() {
  const db = accountingDb();
  const giving = givingDb();
  if (!db || !giving) return;
  const source = new B1GivingSource(giving, db);
  for (const churchId of await churchesWithAccounting(db)) {
    await sweepAll(db, source, churchId);
    const settings = await db.selectFrom("acctSettings").select("timeZone").where("churchId", "=", churchId).executeTakeFirstOrThrow();
    await releaseDueFunds(db, { churchId, today: churchToday(settings.timeZone), createdBy: "system" });
  }
  // Stripe: fees, refunds and payouts since yesterday, for every church with online giving.
  try { await nightlyStripeSync(); } catch (err) { console.error("[accounting] nightly Stripe sync failed:", safeError(err)); }
  let more = true;
  for (let i = 0; more && i < 50; i++) more = (await runQueue(db, source, { limit: 500 })).results.length === 500;
  // Last, with the night's gifts posted: re-add every entry and re-walk the chain. A problem
  // becomes an alert on the treasurer's Home and a line in the server log.
  for (const churchId of await churchesWithAccounting(db)) {
    try {
      const check = await checkLedgerAndAlert(db, churchId);
      if (!check.ok) console.error(`[accounting] ledger check FAILED for ${churchId}: ${check.problems.length} problem(s)`);
    } catch (err) { console.error(`[accounting] ledger check could not run for ${churchId}:`, safeError(err)); }
  }
}

/** True once a day, at the first look after the nightly hour. A restart may repeat it, which is harmless. */
export function nightlyDue(now: Date, lastRunDay: string | null): boolean {
  return now.getUTCHours() >= NIGHTLY_HOUR_UTC && now.toISOString().slice(0, 10) !== lastRunDay;
}

export function startAccountingJobs() {
  if (!accountingDb()) return;
  console.warn("[accounting] background jobs starting");
  listenForStripeEvents();
  setInterval(() => void guarded("recent gifts", postRecentGifts), TWO_MINUTES).unref();
  // A timer of "once every 24 hours" never fires on a server that is redeployed most days, so
  // look every hour and run when the night's turn has come.
  let lastRunDay: string | null = null;
  setInterval(() => {
    const now = new Date();
    if (!nightlyDue(now, lastRunDay)) return;
    void guarded("nightly sweep and ledger check", async () => { await nightly(); lastRunDay = now.toISOString().slice(0, 10); });
  }, ONE_HOUR).unref();
}
