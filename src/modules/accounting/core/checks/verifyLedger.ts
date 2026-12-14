// GENERATED from the accounting package (for-his-glory/accounting). Do not edit here:
// change it there, run its tests, then `node scripts/sync-to-api.mjs`.
import { type Kysely, sql } from "kysely";
import type { AccountingDatabase } from "../db/types.js";
import { GENESIS_HASH, entryHash } from "../posting/hash.js";
import { JOURNAL_COUNTER } from "../posting/PostingService.js";

/**
 * A copy of the chain's head kept OUTSIDE this database (see headAnchor). The hash chain has
 * no secret in it, so someone who can write the database can delete the newest entries, or
 * add a forged one, and rehash. Comparing against anchors kept elsewhere catches that for
 * everything up to the newest anchor.
 */
export interface ChainAnchor {
  entryNumber: number;
  hash: string;
}

export interface LedgerCheck {
  ok: boolean;
  entriesChecked: number;
  head: ChainAnchor | null;
  problems: string[];
}

const PAGE = 500;

/** The newest entry's number and hash, to store somewhere this database's users can't rewrite. */
export async function headAnchor(db: Kysely<AccountingDatabase>, churchId: string): Promise<ChainAnchor | null> {
  const row = await db.selectFrom("acctJournalEntries").select(["entryNumber", "hash"])
    .where("churchId", "=", churchId).orderBy("entryNumber", "desc").limit(1).executeTakeFirst();
  return row ? { entryNumber: Number(row.entryNumber), hash: row.hash } : null;
}

/**
 * The nightly self-check for one church, run on one consistent snapshot so postings that
 * land meanwhile can't cause false alarms:
 * - entry numbers run 1..N with no holes and the journal counter says N;
 * - every entry recomputes to its stored hash and links to the one before;
 * - every entry balances overall and per fund (exact BigInt sums);
 * - the close date matches the close/reopen log, and no entry was posted into a period that
 *   was closed at the time;
 * - the chain still contains every anchor given.
 * Anything edited or deleted behind the app's back shows up here, even by someone with root.
 * Bank and Stripe balance checks join this when those parts are built.
 */
export async function verifyLedger(db: Kysely<AccountingDatabase>, churchId: string, opts: { anchors?: ChainAnchor[] } = {}): Promise<LedgerCheck> {
  return db.transaction().setIsolationLevel("repeatable read").execute(async (trx) => {
    await sql`SELECT 1`.execute(trx); // start the snapshot before the first real read
    const problems: string[] = [];

    const counter = await trx.selectFrom("acctCounters").select("value")
      .where("churchId", "=", churchId).where("name", "=", JOURNAL_COUNTER).executeTakeFirst();
    const counterValue = counter ? Number(counter.value) : 0;

    // The close log replayed in order: [postedAt boundary, lock in force from then on].
    const closes = await trx.selectFrom("acctPeriodCloses").selectAll().where("churchId", "=", churchId).orderBy("afterEntryNumber").orderBy("doneAt").orderBy("id").execute();
    const settings = await trx.selectFrom("acctSettings").select("lockedThroughDate").where("churchId", "=", churchId).executeTakeFirst();
    const logLock = closes.length ? closes[closes.length - 1].throughDate : null;
    if ((settings?.lockedThroughDate ?? null) !== logLock) {
      problems.push(`the close date is ${settings?.lockedThroughDate ?? "not set"} but the close log says ${logLock ?? "not closed"}: it was changed outside closePeriod/reopenPeriod`);
    }
    let prevLogValue: string | null = null;
    for (const c of closes) {
      if ((c.previousThroughDate ?? null) !== prevLogValue) problems.push(`the close log entry of ${c.doneAt} does not follow the one before it`);
      prevLogValue = c.throughDate;
    }
    // The close date in force when an entry was posted: the latest close/reopen made before it.
    // Each close records the last entry number at that moment (exact); rows without it fall
    // back to comparing times.
    const lockAt = (entryNumber: number, postedAt: string): string | null => {
      let lock: string | null = null;
      for (const c of closes) {
        const before = c.afterEntryNumber !== null && c.afterEntryNumber !== undefined
          ? Number(c.afterEntryNumber) < entryNumber
          : c.doneAt < postedAt;
        if (before) lock = c.throughDate;
      }
      return lock;
    };

    const anchors = new Map((opts.anchors ?? []).map((a) => [a.entryNumber, a.hash]));
    for (const [n] of anchors) {
      if (n > counterValue) problems.push(`entry #${n} was anchored but the ledger now ends at #${counterValue}: newer entries were removed`);
    }

    let expectedNumber = 1;
    let prevHash = GENESIS_HASH;
    let checked = 0;
    let head: ChainAnchor | null = null;

    while (expectedNumber <= counterValue) {
      const entries = await trx.selectFrom("acctJournalEntries").selectAll()
        .where("churchId", "=", churchId).where("entryNumber", ">=", expectedNumber).where("entryNumber", "<=", counterValue)
        .orderBy("entryNumber").limit(PAGE).execute();
      if (entries.length === 0) break;
      const ids = entries.map((e) => e.id);
      const lines = await trx.selectFrom("acctJournalLines").selectAll().where("entryId", "in", ids).execute();
      const byEntry = new Map<string, typeof lines>();
      for (const l of lines) {
        const list = byEntry.get(l.entryId) ?? [];
        list.push(l);
        byEntry.set(l.entryId, list);
      }

      for (const raw of entries) {
        const e = { ...raw, entryNumber: Number(raw.entryNumber), sourceVersion: raw.sourceVersion === null ? null : Number(raw.sourceVersion) };
        const ls = (byEntry.get(e.id) ?? []).map((l) => ({ ...l, rawCents: l.amountCents as number | string, lineNo: Number(l.lineNo), amountCents: Number(l.amountCents) }));
        const label = `entry #${e.entryNumber}`;
        if (e.entryNumber !== expectedNumber) {
          problems.push(`entry numbers jump from #${expectedNumber - 1} to #${e.entryNumber}: entries are missing`);
        }
        if (e.prevHash !== prevHash) problems.push(`${label} does not link to the entry before it`);
        if (entryHash(e.prevHash, e, ls) !== e.hash) problems.push(`${label} was changed after posting: its contents no longer match its hash`);
        const anchored = anchors.get(e.entryNumber);
        if (anchored !== undefined && anchored !== e.hash) problems.push(`${label} does not match the copy kept outside the database`);
        const lock = lockAt(e.entryNumber, e.postedAt);
        if (lock && e.entryDate <= lock) problems.push(`${label} is dated ${e.entryDate} but was posted while the books were closed through ${lock}`);
        if (ls.length < 2) problems.push(`${label} has ${ls.length} line(s)`);
        let total = 0n;
        const byFund = new Map<string, bigint>();
        for (const l of ls) {
          if (l.churchId !== churchId) problems.push(`${label} has a line from another church`);
          if (l.amountCents === 0) problems.push(`${label} has a 0 line`);
          const cents = BigInt(String(l.rawCents)); // exact even past 2^53 (mysql2 returns those as strings)
          total += cents;
          byFund.set(l.fundId, (byFund.get(l.fundId) ?? 0n) + cents);
        }
        if (total !== 0n) problems.push(`${label} is out of balance by ${total} cents`);
        for (const [fundId, sum] of byFund) if (sum !== 0n) problems.push(`${label} is out of balance in fund ${fundId} by ${sum} cents`);

        prevHash = e.hash;
        head = { entryNumber: e.entryNumber, hash: e.hash };
        expectedNumber = e.entryNumber + 1;
        checked++;
      }
    }

    if (expectedNumber - 1 !== counterValue) {
      problems.push(`the journal counter says ${counterValue} entries but the ledger ends at #${expectedNumber - 1}: the newest entries are missing or the counter was changed`);
    }
    const beyond = await trx.selectFrom("acctJournalEntries").select("entryNumber")
      .where("churchId", "=", churchId).where("entryNumber", ">", counterValue).limit(1).executeTakeFirst();
    if (beyond) problems.push(`entry #${beyond.entryNumber} is past the journal counter (${counterValue}): it was not posted through the posting service`);

    return { ok: problems.length === 0, entriesChecked: checked, head, problems };
  });
}
