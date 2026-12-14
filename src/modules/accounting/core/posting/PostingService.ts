// GENERATED from the accounting package (for-his-glory/accounting). Do not edit here:
// change it there, run its tests, then `node scripts/sync-to-api.mjs`.
import type { Kysely, Transaction } from "kysely";
import type { AccountingDatabase, AcctJournalEntriesTable, AcctJournalLinesTable, SourceType } from "../db/types.js";
import { LedgerError } from "../errors.js";
import { newId } from "../ids.js";
import { GENESIS_HASH, entryHash } from "./hash.js";
import { addDays, isIsoDate, nowUtc } from "../dates.js";

// The ONE place that writes acctJournalEntries and acctJournalLines (a test enforces this).
// Posting rules, from docs/fund-accounting-data-model.md:
//  1. At least 2 lines, every line non-zero, lines sum to 0.
//  2. Inside the entry, each fund's lines also sum to 0.
//  3. Every account and fund belongs to the church and is active.
//  4. entryDate is after the church's lockedThroughDate (or, when asked, moves to the first open day).
//  5. Header and lines are written in one transaction; reposting an idempotencyKey returns
//     the first entry and posts nothing.
//  6. Each entry's hash covers its contents plus the previous entry's hash (per church).
// Entry numbers are gapless per church: the counter row is locked for the whole posting.

export const JOURNAL_COUNTER = "journal";

const SOURCE_TYPES: ReadonlySet<string> = new Set<SourceType>([
  "gift", "stripe_txn", "payout", "deposit", "deposit_adjust", "money_out", "transfer",
  "release", "bank_line", "opening_balance", "manual", "import", "reversal",
]);

export interface LineInput {
  accountId: string;
  fundId: string;
  amountCents: number; // debit positive, credit negative
  memo?: string | null;
  donationId?: string | null;
  payeeId?: string | null;
}

export interface PostEntryInput {
  churchId: string;
  entryDate: string; // YYYY-MM-DD, church time zone
  /** What to do when entryDate is in a closed period. Automatic corrections use "first_open_day". */
  ifLocked?: "refuse" | "first_open_day";
  memo?: string | null;
  sourceType: SourceType;
  sourceId?: string | null;
  sourceVersion?: number | null;
  idempotencyKey: string;
  postedBy: string;
  lines: LineInput[];
}

export interface PostedEntry {
  entry: AcctJournalEntriesTable;
  lines: AcctJournalLinesTable[];
  /** true when this idempotencyKey was already posted and nothing new was written. */
  alreadyPosted: boolean;
}

function fail(code: string, message: string): never {
  throw new LedgerError(code, message);
}

/** Ids are exactly 11 characters (B1's char(11)); anything else would be padded or trimmed by MySQL. */
const ID = /^[A-Za-z0-9_-]{11}$/;
/** $10 billion in cents: far above any real line, and low enough that sums stay exact. */
const MAX_LINE_CENTS = 1_000_000_000_000;

function checkId(value: string | null | undefined, field: string, required: boolean) {
  if (value === null || value === undefined) {
    if (required) fail("BAD_ID", `${field} is required`);
    return;
  }
  if (typeof value !== "string" || !ID.test(value)) fail("BAD_ID", `${field} must be an 11-character id, got ${JSON.stringify(value)}`);
}

function checkText(value: string | null | undefined, max: number, field: string) {
  if (value === null || value === undefined) return;
  if (typeof value !== "string") fail("BAD_INPUT", `${field} must be text`);
  // A broken character would be stored as U+FFFD and no longer match its hash.
  if (!value.isWellFormed()) fail("BAD_TEXT", `${field} contains a broken character`);
  if (value.length > max) fail("TEXT_TOO_LONG", `${field} is longer than ${max} characters`);
}

/** Rules that need no database: shape, balance overall and per fund. */
export function validateShape(input: PostEntryInput): void {
  checkId(input.churchId, "churchId", true);
  if (!isIsoDate(input.entryDate)) fail("BAD_DATE", `entryDate must be a real YYYY-MM-DD date, got ${JSON.stringify(input.entryDate)}`);
  if (!SOURCE_TYPES.has(input.sourceType)) fail("BAD_SOURCE_TYPE", `unknown sourceType ${JSON.stringify(input.sourceType)}`);
  if (!input.idempotencyKey) fail("BAD_IDEMPOTENCY_KEY", "idempotencyKey is required");
  checkText(input.idempotencyKey, 191, "idempotencyKey");
  if (!input.postedBy) fail("BAD_INPUT", "postedBy is required");
  checkText(input.postedBy, 64, "postedBy");
  if (input.sourceVersion !== null && input.sourceVersion !== undefined && !Number.isSafeInteger(input.sourceVersion)) fail("BAD_INPUT", "sourceVersion must be an integer");
  checkText(input.memo, 500, "memo");
  checkText(input.sourceId, 255, "sourceId");
  if (!Array.isArray(input.lines) || input.lines.length < 2) fail("TOO_FEW_LINES", "an entry needs at least 2 lines");
  if (input.lines.length > 5000) fail("TOO_MANY_LINES", "an entry can have at most 5000 lines");

  // BigInt, so no total can lose a cent however many large lines there are.
  let total = 0n;
  const byFund = new Map<string, bigint>();
  for (const [i, line] of input.lines.entries()) {
    checkId(line.accountId, `line ${i + 1} accountId`, true);
    checkId(line.fundId, `line ${i + 1} fundId`, true);
    checkId(line.donationId, `line ${i + 1} donationId`, false);
    checkId(line.payeeId, `line ${i + 1} payeeId`, false);
    if (!Number.isSafeInteger(line.amountCents)) fail("BAD_AMOUNT", `line ${i + 1}: amountCents must be a whole number of cents`);
    if (line.amountCents === 0) fail("ZERO_LINE", `line ${i + 1} is 0`);
    if (Math.abs(line.amountCents) > MAX_LINE_CENTS) fail("BAD_AMOUNT", `line ${i + 1} is implausibly large`);
    checkText(line.memo, 500, `line ${i + 1} memo`);
    const cents = BigInt(line.amountCents);
    total += cents;
    byFund.set(line.fundId, (byFund.get(line.fundId) ?? 0n) + cents);
  }
  if (total !== 0n) fail("UNBALANCED", `lines sum to ${total} cents, not 0`);
  for (const [fundId, sum] of byFund) {
    if (sum !== 0n) fail("FUND_UNBALANCED", `fund ${fundId} lines sum to ${sum} cents, not 0; move money between funds with lines in both`);
  }
}

// Same key, same money: source, lines and the reversal link must match. Date and memo are not
// compared, because a correction moved to the first open day is stored under another date;
// posters that change a date put a new version in the key (gift:<id>:<version>).
function sameContent(input: PostEntryInput, entry: AcctJournalEntriesTable, lines: AcctJournalLinesTable[], reversesEntryId: string | null): boolean {
  if ((entry.reversesEntryId ?? null) !== reversesEntryId) return false;
  if (entry.sourceType !== input.sourceType) return false;
  if ((entry.sourceId ?? null) !== (input.sourceId ?? null)) return false;
  if ((entry.sourceVersion ?? null) !== (input.sourceVersion ?? null)) return false;
  if (lines.length !== input.lines.length) return false;
  const sorted = [...lines].sort((a, b) => a.lineNo - b.lineNo);
  return sorted.every((l, i) => {
    const x = input.lines[i];
    return l.accountId === x.accountId && l.fundId === x.fundId && Number(l.amountCents) === x.amountCents
      && (l.donationId ?? null) === (x.donationId ?? null) && (l.payeeId ?? null) === (x.payeeId ?? null);
  });
}

// Reads inside a posting transaction are locking reads (FOR SHARE): they always see the latest
// committed rows. A plain read would fix the transaction's view of the database, so a caller
// that read something before the counter lock (the gift poster, reverseEntry) would then miss
// entries other postings committed meanwhile and see a "missing" previous entry.
async function loadEntry(trx: Kysely<AccountingDatabase>, churchId: string, entryId: string) {
  const entry = await trx.selectFrom("acctJournalEntries").selectAll().where("churchId", "=", churchId).where("id", "=", entryId).forShare().executeTakeFirst();
  if (!entry) return null;
  const lines = await trx.selectFrom("acctJournalLines").selectAll().where("entryId", "=", entryId).orderBy("lineNo").forShare().execute();
  return { entry: normaliseEntry(entry), lines: lines.map(normaliseLine) };
}

function normaliseEntry(e: AcctJournalEntriesTable): AcctJournalEntriesTable {
  return { ...e, entryNumber: Number(e.entryNumber), sourceVersion: e.sourceVersion === null ? null : Number(e.sourceVersion) };
}
function normaliseLine(l: AcctJournalLinesTable): AcctJournalLinesTable {
  return { ...l, lineNo: Number(l.lineNo), amountCents: Number(l.amountCents) };
}

interface InternalOptions {
  reversesEntryId?: string;
  /** Reversals may touch accounts and funds deactivated since: undoing must always be possible. */
  allowInactive?: boolean;
  /** Checked inside the posting transaction, after the church's counter is locked. */
  beforeWrite?: (trx: Transaction<AccountingDatabase>) => Promise<void>;
}

async function postInternal(db: Kysely<AccountingDatabase>, input: PostEntryInput, opts: InternalOptions): Promise<PostedEntry> {
  validateShape(input);
  return db.transaction().execute((trx) => postWithin(trx, input, opts));
}

/**
 * Posts an entry inside a transaction the caller already holds, for the module's own
 * composite postings (opening balances now; deposits and money out later) that must write
 * their detail rows and the entry together or not at all. Same rules as postEntry, which
 * should be used everywhere else. Reversals still go through reverseEntry only.
 */
export async function postEntryInTransaction(trx: Transaction<AccountingDatabase>, input: PostEntryInput): Promise<PostedEntry> {
  if (input.sourceType === "reversal" || String(input.idempotencyKey ?? "").startsWith("reversal:")) {
    fail("USE_REVERSE_ENTRY", "reversals must be posted with reverseEntry");
  }
  validateShape(input);
  return postWithin(trx, input, {});
}

async function postWithin(trx: Transaction<AccountingDatabase>, input: PostEntryInput, opts: InternalOptions): Promise<PostedEntry> {
  {
    // Lock the church's journal counter first. Every ledger write and every period close
    // takes this lock, so postings for one church run one at a time.
    const counter = await trx.selectFrom("acctCounters").select("value")
      .where("churchId", "=", input.churchId).where("name", "=", JOURNAL_COUNTER)
      .forUpdate().executeTakeFirst();
    if (!counter) fail("CHURCH_NOT_SET_UP", `church ${input.churchId} has no accounting set up`);
    const lastNumber = Number(counter.value);

    const existing = await trx.selectFrom("acctJournalEntries").select("id")
      .where("churchId", "=", input.churchId).where("idempotencyKey", "=", input.idempotencyKey).forShare().executeTakeFirst();
    if (existing) {
      const loaded = (await loadEntry(trx, input.churchId, existing.id))!;
      if (!sameContent(input, loaded.entry, loaded.lines, opts.reversesEntryId ?? null)) {
        fail("IDEMPOTENCY_CONFLICT", `idempotencyKey ${input.idempotencyKey} was already posted with different contents (entry #${loaded.entry.entryNumber})`);
      }
      return { ...loaded, alreadyPosted: true };
    }

    const settings = await trx.selectFrom("acctSettings").select(["lockedThroughDate"])
      .where("churchId", "=", input.churchId).forShare().executeTakeFirst();
    if (!settings) fail("CHURCH_NOT_SET_UP", `church ${input.churchId} has no accounting settings`);
    let entryDate = input.entryDate;
    let memo = input.memo ?? null;
    const lock = settings.lockedThroughDate;
    if (lock && entryDate <= lock) {
      if (input.ifLocked !== "first_open_day") fail("PERIOD_LOCKED", `${entryDate} is in a closed period (books closed through ${lock})`);
      const original = entryDate;
      entryDate = addDays(lock, 1);
      const note = `Belongs to ${original}; posted on the first open day`;
      memo = memo ? `${memo} (${note})` : note;
      checkText(memo, 500, "memo");
    }

    const accountIds = [...new Set(input.lines.map((l) => l.accountId))];
    const fundIds = [...new Set(input.lines.map((l) => l.fundId))];
    // FOR SHARE: an account or fund can't be deactivated halfway through this posting.
    const accounts = await trx.selectFrom("acctAccounts").select(["id", "active"])
      .where("churchId", "=", input.churchId).where("id", "in", accountIds).forShare().execute();
    const funds = await trx.selectFrom("acctFunds").select(["id", "active"])
      .where("churchId", "=", input.churchId).where("id", "in", fundIds).forShare().execute();
    for (const id of accountIds) {
      const a = accounts.find((x) => x.id === id);
      if (!a) fail("UNKNOWN_ACCOUNT", `account ${id} is not one of this church's accounts`);
      if (!Number(a.active) && !opts.allowInactive) fail("INACTIVE_ACCOUNT", `account ${id} is inactive`);
    }
    for (const id of fundIds) {
      const f = funds.find((x) => x.id === id);
      if (!f) fail("UNKNOWN_FUND", `fund ${id} is not one of this church's funds`);
      if (!Number(f.active) && !opts.allowInactive) fail("INACTIVE_FUND", `fund ${id} is inactive`);
    }

    if (opts.beforeWrite) await opts.beforeWrite(trx);

    let prevHash = GENESIS_HASH;
    if (lastNumber > 0) {
      const prev = await trx.selectFrom("acctJournalEntries").select("hash")
        .where("churchId", "=", input.churchId).where("entryNumber", "=", lastNumber).forShare().executeTakeFirst();
      if (!prev) fail("CHAIN_BROKEN", `entry #${lastNumber} is missing; run the ledger check`);
      prevHash = prev.hash;
    }

    const entryId = newId();
    const entry: AcctJournalEntriesTable = {
      id: entryId,
      churchId: input.churchId,
      entryNumber: lastNumber + 1,
      entryDate,
      memo,
      sourceType: input.sourceType,
      sourceId: input.sourceId ?? null,
      sourceVersion: input.sourceVersion ?? null,
      idempotencyKey: input.idempotencyKey,
      reversesEntryId: opts.reversesEntryId ?? null,
      postedAt: nowUtc(),
      postedBy: input.postedBy,
      prevHash,
      hash: "",
    };
    const lines: AcctJournalLinesTable[] = input.lines.map((l, i) => ({
      id: newId(),
      churchId: input.churchId,
      entryId,
      lineNo: i + 1,
      accountId: l.accountId,
      fundId: l.fundId,
      amountCents: l.amountCents,
      memo: l.memo ?? null,
      donationId: l.donationId ?? null,
      payeeId: l.payeeId ?? null,
    }));
    entry.hash = entryHash(prevHash, entry, lines);

    await trx.insertInto("acctJournalEntries").values(entry).execute();
    await trx.insertInto("acctJournalLines").values(lines).execute();
    await trx.updateTable("acctCounters").set({ value: entry.entryNumber })
      .where("churchId", "=", input.churchId).where("name", "=", JOURNAL_COUNTER).execute();

    return { entry, lines, alreadyPosted: false };
  }
}

/** Post a balanced entry. Throws LedgerError (with a stable `code`) when a rule is broken. */
export async function postEntry(db: Kysely<AccountingDatabase>, input: PostEntryInput): Promise<PostedEntry> {
  // Reversals carry a link to the entry they undo and may be posted only once per entry,
  // so they go through reverseEntry, never here.
  if (input.sourceType === "reversal" || String(input.idempotencyKey ?? "").startsWith("reversal:")) {
    fail("USE_REVERSE_ENTRY", "reversals must be posted with reverseEntry");
  }
  return postInternal(db, input, {});
}

export interface ReverseEntryInput {
  churchId: string;
  entryId: string;
  /** Defaults to the original entry's date, moved to the first open day if that period is closed. */
  entryDate?: string;
  memo?: string;
  postedBy: string;
  idempotencyKey?: string;
}

/**
 * The only way to undo a posted entry: a new entry with the same lines and opposite signs.
 * An entry can be reversed once. A voided check is a reversal dated on the void day.
 */
export async function reverseEntry(db: Kysely<AccountingDatabase>, input: ReverseEntryInput): Promise<PostedEntry> {
  return db.transaction().execute((trx) => reverseEntryInTransaction(trx, input));
}

/** reverseEntry inside a transaction the caller holds (the gift poster reverses and reposts a changed gift together). */
export async function reverseEntryInTransaction(trx: Transaction<AccountingDatabase>, input: ReverseEntryInput): Promise<PostedEntry> {
  const original = await loadEntry(trx, input.churchId, input.entryId);
  if (!original) fail("UNKNOWN_ENTRY", `entry ${input.entryId} is not one of this church's entries`);
  const { entry, lines } = original;
  if (input.entryDate && input.entryDate < entry.entryDate) {
    fail("BEFORE_ORIGINAL", `a reversal can't be dated before the entry it reverses (${entry.entryDate})`);
  }

  const reversal: PostEntryInput = {
    churchId: input.churchId,
    entryDate: input.entryDate ?? entry.entryDate,
    ifLocked: input.entryDate ? "refuse" : "first_open_day",
    memo: input.memo ?? `Reverses entry #${entry.entryNumber}`,
    sourceType: "reversal",
    sourceId: entry.id,
    sourceVersion: null,
    idempotencyKey: input.idempotencyKey ?? `reversal:${entry.id}`,
    postedBy: input.postedBy,
    lines: lines.map((l) => ({
      accountId: l.accountId,
      fundId: l.fundId,
      amountCents: -l.amountCents,
      memo: l.memo,
      donationId: l.donationId,
      payeeId: l.payeeId,
    })),
  };
  validateShape(reversal);
  return postWithin(trx, reversal, {
    reversesEntryId: entry.id,
    allowInactive: true,
    beforeWrite: async (trx) => {
      const already = await trx.selectFrom("acctJournalEntries").select("entryNumber")
        .where("reversesEntryId", "=", entry.id).forShare().executeTakeFirst();
      if (already) fail("ALREADY_REVERSED", `entry #${entry.entryNumber} was already reversed by entry #${already.entryNumber}`);
    },
  });
}
