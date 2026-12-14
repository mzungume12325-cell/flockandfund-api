import { accountingDb, givingDb } from "./AccountingDb.js";
import { B1GivingSource } from "./B1GivingSource.js";
import { churchesWithAccounting } from "./AccountingService.js";
import { safeError } from "./AccountingRouter.js";
import { runQueue, sweepAll, sweepRecent } from "./core/gifts/giftPoster.js";
import { releaseDueFunds } from "./core/money/transfers.js";
import { churchToday } from "./core/close/monthClose.js";

// Keeps the books in step with B1's gifts without touching B1's own giving code: instead of
// hooks on every place B1 saves a gift, the poster looks for new gifts every two minutes and
// re-checks every gift once a night (which is how an edit or a deletion reaches the books).
// The treasurer's screens also ask for a refresh when they open, so they never wait on this.

const TWO_MINUTES = 2 * 60_000;
const ONE_DAY = 24 * 60 * 60_000;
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
  let more = true;
  for (let i = 0; more && i < 50; i++) more = (await runQueue(db, source, { limit: 500 })).results.length === 500;
}

export function startAccountingJobs() {
  if (!accountingDb()) return;
  console.warn("[accounting] background jobs starting");
  setInterval(() => void guarded("recent gifts", postRecentGifts), TWO_MINUTES).unref();
  setInterval(() => void guarded("nightly sweep", nightly), ONE_DAY).unref();
}
