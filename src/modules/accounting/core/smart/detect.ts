// GENERATED from the accounting package (for-his-glory/accounting). Do not edit here:
// change it there, run its tests, then `node scripts/sync-to-api.mjs`.
import type { Kysely } from "kysely";
import type { AccountingDatabase } from "../db/types.js";
import { accountItems, clearedThrough, itemKey, voidPairs, type Item } from "../bank/bank.js";
import { choiceKey, looksLikeStripePayout, payeeKey } from "../bank/suggest.js";
import { addDays } from "../dates.js";
import { dollars } from "../money/common.js";
import { fundBalances } from "../reports/statements.js";

// What the Smart plan's bookkeeper notices, worked out from the ledger alone. Nothing here calls a
// model and nothing here writes: every function reads the church's own books and returns what it
// found, with the entries it used, so the screen can always say why. The treasurer decides.

type Db = Kysely<AccountingDatabase>;

export interface EntryRef { entryId: string; number: number; date: string; cents?: number }

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** "2026-12-09" → "Dec 9". */
export const shortDay = (iso: string) => `${MONTHS[Number(iso.slice(5, 7)) - 1]} ${Number(iso.slice(8, 10))}`;
const daysBetween = (a: string, b: string) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);
const median = (xs: number[]) => { const s = [...xs].sort((a, b) => a - b); return s.length % 2 ? s[(s.length - 1) / 2] : Math.round((s[s.length / 2 - 1] + s[s.length / 2]) / 2); };

// ---------- bank lines: sorted the same as last time, or matched to what the books already have ----------

export interface PastChoice { accountId: string; fundId: string; times: number; entries: EntryRef[] }

export interface OpenLine {
  bankTxnId: string;
  bankAccountId: string;
  bankName: string;
  date: string;
  description: string;
  amountCents: number;
  checkNumber: string | null;
  /** "+PAYEE WORDS" or "-PAYEE WORDS": money in and out are kept apart. Empty when the description has too little to go on. */
  payee: string;
  /** What the treasurer chose for this payee before, with the entries it comes from. */
  past: PastChoice | null;
  /** An entry already in the books that this line looks like, offered as a match instead of a new entry. */
  match: { entryId: string | null; cutoverItemId: string | null; number: number | null; date: string; memo: string | null; checkNumber: string | null; rule: "check" | "amount_and_date"; daysApart: number; others: number } | null;
}

/**
 * Every bank line still waiting (not matched, not ignored, dated after the books started), with the
 * choice made for its payee last time and, where one stands out, the entry it matches.
 *
 * Matching is by exact amount only: the same check number, or the nearest item from 45 days before
 * to 5 days after the line. The automatic matcher at import already took the pairs with one clear
 * candidate inside its tighter window; what is offered here is left for the treasurer to approve.
 * An item is offered to one bank line only.
 */
export async function openLines(db: Db, input: { churchId: string }): Promise<OpenLine[]> {
  const settings = await db.selectFrom("acctSettings").select("cutoverDate").where("churchId", "=", input.churchId).executeTakeFirst();
  const start = settings?.cutoverDate ? String(settings.cutoverDate).slice(0, 10) : null;
  const banks = await db.selectFrom("acctBankAccounts").selectAll().where("churchId", "=", input.churchId).where("active", "=", 1).orderBy("name").execute();
  const out: OpenLine[] = [];
  for (const bank of banks) {
    const txns = (await db.selectFrom("acctBankTxns as t").selectAll("t")
      .where("t.churchId", "=", input.churchId).where("t.bankAccountId", "=", bank.id).where("t.ignoredReason", "is", null)
      .where((eb) => eb.not(eb.exists(eb.selectFrom("acctBankMatches as m").select("m.id").whereRef("m.bankTxnId", "=", "t.id"))))
      .orderBy("t.txnDate").orderBy("t.id").execute()).filter((t) => !start || t.txnDate > start);
    if (!txns.length) continue;

    // What was chosen before, per payee, with the entries behind it.
    const pastRows = await db.selectFrom("acctBankTxns as t")
      .innerJoin("acctJournalEntries as e", (j) => j.onRef("e.sourceId", "=", "t.id").on("e.sourceType", "=", "bank_line"))
      .innerJoin("acctJournalLines as l", "l.entryId", "e.id")
      .leftJoin("acctJournalEntries as r", "r.reversesEntryId", "e.id")
      .select(["t.description", "t.amountCents", "l.accountId", "l.fundId", "e.id", "e.entryNumber", "e.entryDate"])
      .where("t.churchId", "=", input.churchId).where("t.bankAccountId", "=", bank.id)
      .where("e.churchId", "=", input.churchId).where("l.accountId", "!=", bank.accountId).where("r.id", "is", null)
      .orderBy("e.entryNumber").execute();
    const past = new Map<string, PastChoice>();
    for (const row of pastRows) {
      const key = choiceKey(row.description, Number(row.amountCents));
      if (!key || looksLikeStripePayout(row.description, Number(row.amountCents))) continue;
      const had = past.get(key);
      const entries = [...(had?.entries ?? []), { entryId: row.id, number: Number(row.entryNumber), date: row.entryDate }].slice(-3);
      past.set(key, { accountId: row.accountId, fundId: row.fundId, times: (had?.times ?? 0) + 1, entries });
    }

    // Items on the bank's ledger account that no bank line has taken yet.
    const { items, voidedChecks, cleared } = await db.transaction().execute(async (trx) => {
      const takenRows = await trx.selectFrom("acctBankMatches").select(["entryId", "cutoverItemId"]).where("churchId", "=", input.churchId).where("accountId", "=", bank.accountId).execute();
      const taken = new Set(takenRows.map(itemKey));
      const all = await accountItems(trx, input.churchId, bank.accountId);
      const paired = voidPairs(all).flat();
      const voided = new Set(paired.map(itemKey));
      return {
        items: all.filter((i) => i.amountCents !== 0 && !taken.has(itemKey(i)) && !voided.has(itemKey(i))),
        voidedChecks: new Set(paired.map((i) => i.checkNumber).filter((n): n is string => !!n)),
        cleared: await clearedThrough(trx, input.churchId, bank.accountId),
      };
    });

    const best = new Map<string, { item: Item; rule: "check" | "amount_and_date"; daysApart: number; others: number }>();
    for (const t of txns) {
      const amount = Number(t.amountCents);
      if (t.checkNumber && voidedChecks.has(t.checkNumber)) continue;
      const fits = (i: Item) => { const end = cleared.get(itemKey(i)); return !end || t.txnDate <= end; };
      const byCheck = t.checkNumber ? items.filter((i) => i.checkNumber === t.checkNumber && i.amountCents === amount && i.date <= t.txnDate && fits(i)) : [];
      const list = byCheck.length ? byCheck
        : items.filter((i) => i.amountCents === amount && i.date >= addDays(t.txnDate, -45) && i.date <= addDays(t.txnDate, 5)
          && !(t.checkNumber && i.checkNumber && i.checkNumber !== t.checkNumber) && fits(i));
      if (!list.length) continue;
      const ranked = list.map((item) => ({ item, apart: Math.abs(daysBetween(item.date, t.txnDate)) })).sort((a, b) => a.apart - b.apart);
      // Two items equally near: no way to tell them apart, so nothing is offered.
      if (ranked.length > 1 && ranked[0].apart === ranked[1].apart) continue;
      best.set(t.id, { item: ranked[0].item, rule: byCheck.length ? "check" : "amount_and_date", daysApart: ranked[0].apart, others: ranked.length - 1 });
    }
    // An item goes to the bank line nearest to it; the other lines get no match offered.
    const winner = new Map<string, string>();
    for (const t of txns) {
      const b = best.get(t.id);
      if (!b) continue;
      const k = itemKey(b.item);
      const current = winner.get(k);
      if (!current || b.daysApart < best.get(current)!.daysApart) winner.set(k, t.id);
    }

    for (const t of txns) {
      const amount = Number(t.amountCents);
      const stripe = looksLikeStripePayout(t.description, amount);
      const key = stripe ? "" : choiceKey(t.description, amount);
      const b = best.get(t.id);
      const m = b && winner.get(itemKey(b.item)) === t.id ? b : null;
      out.push({
        bankTxnId: t.id, bankAccountId: bank.id, bankName: bank.name, date: t.txnDate, description: t.description, amountCents: amount, checkNumber: t.checkNumber,
        payee: key, past: key ? past.get(key) ?? null : null,
        match: m ? {
          entryId: m.item.entryId, cutoverItemId: m.item.cutoverItemId, number: m.item.entryNumber, date: m.item.date, memo: m.item.memo, checkNumber: m.item.checkNumber,
          rule: m.rule, daysApart: m.daysApart, others: m.others,
        } : null,
      });
    }
  }
  return out;
}

// ---------- payments already in the books: bills and things worth a look ----------

interface Payment {
  /** p:<payeeId> for a payment written to a payee, k:<payee key> for a bank line added to the books. */
  group: string;
  name: string;
  payeeId: string | null;
  moneyOutId: string | null;
  date: string;
  cents: number;
  entryId: string;
  number: number;
  accountId: string;
  fundId: string;
  method: string | null;
  checkNumber: string | null;
  paidFromAccountId: string;
}

async function payments(db: Db, churchId: string, since: string): Promise<Payment[]> {
  const out: Payment[] = [];
  const paid = await db.selectFrom("acctMoneyOut as m").innerJoin("acctJournalEntries as e", "e.id", "m.entryId").leftJoin("acctPayees as p", "p.id", "m.payeeId")
    .select(["m.id", "m.paidOn", "m.payeeId", "p.name", "m.method", "m.checkNumber", "m.totalCents", "m.entryId", "e.entryNumber", "m.paidFromAccountId"])
    .where("m.churchId", "=", churchId).where("m.voidEntryId", "is", null).where("m.paidOn", ">=", since).orderBy("m.paidOn").orderBy("e.entryNumber").execute();
  const first = new Map<string, { accountId: string; fundId: string }>();
  if (paid.length) {
    const lines = await db.selectFrom("acctMoneyOutLines").select(["moneyOutId", "accountId", "fundId", "lineNo"]).where("churchId", "=", churchId)
      .where("moneyOutId", "in", paid.map((m) => m.id)).orderBy("lineNo", "desc").execute();
    for (const l of lines) first.set(l.moneyOutId, { accountId: l.accountId, fundId: l.fundId });
  }
  for (const m of paid) {
    const f = first.get(m.id);
    if (!f) continue;
    out.push({
      group: m.payeeId ? `p:${m.payeeId}` : "", name: m.name ?? "", payeeId: m.payeeId, moneyOutId: m.id, date: m.paidOn, cents: Number(m.totalCents), entryId: m.entryId,
      number: Number(m.entryNumber), accountId: f.accountId, fundId: f.fundId, method: m.method, checkNumber: m.checkNumber, paidFromAccountId: m.paidFromAccountId,
    });
  }
  // Automatic payments the treasurer added to the books from a bank line (money out only).
  const lines = await db.selectFrom("acctBankTxns as t").innerJoin("acctBankAccounts as b", "b.id", "t.bankAccountId")
    .innerJoin("acctJournalEntries as e", (j) => j.onRef("e.sourceId", "=", "t.id").on("e.sourceType", "=", "bank_line"))
    .innerJoin("acctJournalLines as l", "l.entryId", "e.id").innerJoin("acctAccounts as a", "a.id", "l.accountId")
    .leftJoin("acctJournalEntries as r", "r.reversesEntryId", "e.id")
    .select(["t.description", "t.amountCents", "t.txnDate", "e.id", "e.entryNumber", "l.accountId", "l.fundId", "b.accountId as bankLedger"])
    .where("t.churchId", "=", churchId).where("e.churchId", "=", churchId).where("r.id", "is", null).where("a.type", "=", "expense")
    .where("t.txnDate", ">=", since).whereRef("l.accountId", "!=", "b.accountId").orderBy("t.txnDate").orderBy("e.entryNumber").execute();
  for (const l of lines) {
    const key = payeeKey(l.description);
    if (!key || Number(l.amountCents) === 0) continue;
    out.push({
      group: `k:${key}`, name: key, payeeId: null, moneyOutId: null, date: l.txnDate, cents: Math.abs(Number(l.amountCents)), entryId: l.id, number: Number(l.entryNumber),
      accountId: l.accountId, fundId: l.fundId, method: null, checkNumber: null, paidFromAccountId: l.bankLedger,
    });
  }
  return out;
}

const monthOf = (iso: string) => iso.slice(0, 7);
function monthsBack(ym: string, n: number): string {
  const d = new Date(Date.UTC(Number(ym.slice(0, 4)), Number(ym.slice(5, 7)) - 1 - n, 1));
  return d.toISOString().slice(0, 7);
}

export interface RecurringBill {
  /** recurring:<group>:<YYYY-MM>: one nudge per payee per month. */
  subjectKey: string;
  name: string;
  payeeId: string | null;
  usualCents: number;
  /** The day of the month it is usually paid on. */
  usualDay: number;
  accountId: string;
  fundId: string;
  /** How many of the four months before this one it was paid in. */
  monthsSeen: number;
  entries: EntryRef[];
}

/**
 * Bills the church pays every month that have not been seen this month: the same payee, paid in at
 * least three of the four months before this one, each time within 30% of the usual amount, and
 * today is three or more days past the usual day. Nothing is drafted: it is only a nudge.
 */
export async function recurringBills(db: Db, input: { churchId: string; today: string }): Promise<RecurringBill[]> {
  const month = monthOf(input.today);
  const since = `${monthsBack(month, 6)}-01`;
  const all = (await payments(db, input.churchId, since)).filter((p) => p.group);
  const waiting = await db.selectFrom("acctBankTxns as t").select(["t.description"]).where("t.churchId", "=", input.churchId).where("t.ignoredReason", "is", null)
    .where("t.txnDate", ">=", `${month}-01`)
    .where((eb) => eb.not(eb.exists(eb.selectFrom("acctBankMatches as m").select("m.id").whereRef("m.bankTxnId", "=", "t.id")))).execute();
  const waitingKeys = new Set(waiting.map((t) => payeeKey(t.description)).filter(Boolean));
  const groups = new Map<string, Payment[]>();
  for (const p of all) groups.set(p.group, [...(groups.get(p.group) ?? []), p]);
  const out: RecurringBill[] = [];
  const lastFour = [1, 2, 3, 4].map((n) => monthsBack(month, n));
  for (const [group, list] of groups) {
    if (list.some((p) => monthOf(p.date) === month)) continue;
    const before = list.filter((p) => monthOf(p.date) < month);
    const usual = median(before.map((p) => p.cents));
    const similar = before.filter((p) => Math.abs(p.cents - usual) <= usual * 0.3);
    const seen = lastFour.filter((m) => similar.some((p) => monthOf(p.date) === m));
    if (seen.length < 3) continue;
    const usualDay = median(similar.map((p) => Number(p.date.slice(8, 10))));
    if (Number(input.today.slice(8, 10)) < usualDay + 3) continue;
    const name = list[list.length - 1].name;
    // Already waiting in this month's bank lines: it will be sorted there, so no nudge.
    if (waitingKeys.has(payeeKey(name))) continue;
    const last = similar[similar.length - 1];
    out.push({
      subjectKey: `recurring:${group}:${month}`.slice(0, 120), name, payeeId: last.payeeId, usualCents: usual, usualDay, accountId: last.accountId, fundId: last.fundId,
      monthsSeen: seen.length, entries: similar.slice(-3).map((p) => ({ entryId: p.entryId, number: p.number, date: p.date, cents: p.cents })),
    });
  }
  return out.sort((a, b) => a.usualDay - b.usualDay || a.name.localeCompare(b.name));
}

export type FlagType = "duplicate" | "unusual_amount" | "restricted_new_category" | "uncashed_check" | "restricted_below_zero";

export interface Flag {
  subjectKey: string;
  flag: FlagType;
  title: string;
  /** A plain sentence built from the figures below; the screen works with this alone. */
  detail: string;
  entries: EntryRef[];
  /** The figures the sentence uses, as shown (e.g. "$412.68", "Dec 9"). Wording written for us may use these and no others. */
  facts: Record<string, string>;
}

/**
 * Things worth a second look, each found by a fixed rule:
 * - the same payee paid the same amount twice within 7 days (the later one in the last 60 days);
 * - a payment in the last 45 days at least twice, or at most 40%, of the payee's usual amount (the
 *   middle of at least three earlier payments), and at least $50 away from it;
 * - a fund restricted by donors paying, in the last 45 days, for a category it has never paid for
 *   before (once it has at least three earlier expense lines);
 * - a check written 60 or more days ago that no bank line has matched, where the bank file covers those days;
 * - a fund restricted by donors below zero.
 */
export async function flags(db: Db, input: { churchId: string; today: string }): Promise<Flag[]> {
  const { churchId, today } = input;
  const out: Flag[] = [];
  const all = await payments(db, churchId, addDays(today, -400));
  const named = all.filter((p) => p.moneyOutId && p.payeeId);
  const ref = (p: Payment): EntryRef => ({ entryId: p.entryId, number: p.number, date: p.date, cents: p.cents });

  const byPayee = new Map<string, Payment[]>();
  for (const p of named) byPayee.set(p.payeeId!, [...(byPayee.get(p.payeeId!) ?? []), p]);
  for (const list of byPayee.values()) {
    for (let i = 0; i < list.length; i++) {
      const b = list[i];
      const a = list.slice(0, i).reverse().find((x) => x.cents === b.cents && daysBetween(x.date, b.date) <= 7);
      if (a && b.date >= addDays(today, -60)) {
        const facts = { payee: b.name, amount: dollars(b.cents), first: shortDay(a.date), second: shortDay(b.date) };
        out.push({
          subjectKey: `duplicate:${a.moneyOutId}:${b.moneyOutId}`, flag: "duplicate", title: "This may have been paid twice", entries: [ref(a), ref(b)], facts,
          detail: `${facts.payee} was paid ${facts.amount} on ${facts.first} and again on ${facts.second}. If one of them is a mistake, void it. If both are right, mark this fine.`,
        });
      }
      const earlier = list.slice(0, i);
      if (b.date >= addDays(today, -45) && earlier.length >= 3) {
        const usual = median(earlier.map((x) => x.cents));
        if (usual > 0 && Math.abs(b.cents - usual) >= 5000 && (b.cents >= usual * 2 || b.cents <= usual * 0.4)) {
          const facts = { payee: b.name, amount: dollars(b.cents), day: shortDay(b.date), usual: dollars(usual), payments: String(earlier.length) };
          out.push({
            subjectKey: `unusual_amount:${b.moneyOutId}`, flag: "unusual_amount", title: "An amount far from the usual", entries: [ref(b), ...earlier.slice(-3).map(ref)], facts,
            detail: `${facts.payee} was paid ${facts.amount} on ${facts.day}. The usual is about ${facts.usual}, going by the ${facts.payments} payments before it.`,
          });
        }
      }
    }
  }

  // Restricted funds paying for a category they never paid for before.
  const restricted = await db.selectFrom("acctFunds").select(["id", "name"]).where("churchId", "=", churchId).where("restriction", "=", "with_donor").execute();
  if (restricted.length) {
    const lines = await db.selectFrom("acctMoneyOutLines as l").innerJoin("acctMoneyOut as m", "m.id", "l.moneyOutId").innerJoin("acctJournalEntries as e", "e.id", "m.entryId")
      .innerJoin("acctAccounts as a", "a.id", "l.accountId")
      .select(["l.fundId", "l.accountId", "a.name as accountName", "l.amountCents", "m.paidOn", "m.entryId", "e.entryNumber"])
      .where("l.churchId", "=", churchId).where("m.voidEntryId", "is", null).where("a.type", "=", "expense").where("l.fundId", "in", restricted.map((f) => f.id))
      .orderBy("m.paidOn").orderBy("e.entryNumber").execute();
    const seen = new Map<string, { accounts: Set<string>; n: number }>();
    for (const l of lines) {
      const s = seen.get(l.fundId) ?? { accounts: new Set<string>(), n: 0 };
      if (l.paidOn >= addDays(today, -45) && s.n >= 3 && !s.accounts.has(l.accountId)) {
        const facts = { fund: restricted.find((f) => f.id === l.fundId)!.name, amount: dollars(Number(l.amountCents)), category: l.accountName, day: shortDay(l.paidOn) };
        out.push({
          subjectKey: `restricted_new_category:${l.entryId}:${l.accountId}`, flag: "restricted_new_category", title: "A restricted fund paid for something new",
          entries: [{ entryId: l.entryId, number: Number(l.entryNumber), date: l.paidOn, cents: Number(l.amountCents) }], facts,
          detail: `${facts.fund} paid ${facts.amount} for ${facts.category} on ${facts.day}. This fund has not paid for ${facts.category} before. Donors gave to it for a purpose, so please check this fits.`,
        });
      }
      s.accounts.add(l.accountId);
      s.n++;
      seen.set(l.fundId, s);
    }
  }

  // Checks no bank line has matched after 60 days, where the bank file reaches that far.
  const oldChecks = named.filter((p) => p.method === "check" && p.date <= addDays(today, -60));
  if (oldChecks.length) {
    const banks = await db.selectFrom("acctBankAccounts as b")
      .select(["b.accountId", (eb) => eb.selectFrom("acctBankTxns as t").select((x) => x.fn.max("t.txnDate").as("d")).whereRef("t.bankAccountId", "=", "b.id").as("lastLine")])
      .where("b.churchId", "=", churchId).where("b.active", "=", 1).execute();
    const reach = new Map(banks.map((b) => [b.accountId, b.lastLine ? String(b.lastLine).slice(0, 10) : ""]));
    const ids = oldChecks.map((p) => p.entryId);
    const matched = new Set((await db.selectFrom("acctBankMatches").select("entryId").where("churchId", "=", churchId).where("entryId", "in", ids).execute()).map((r) => r.entryId));
    const ticked = new Set((await db.selectFrom("acctClearedItems").select("entryId").where("churchId", "=", churchId).where("entryId", "in", ids).execute()).map((r) => r.entryId));
    for (const p of oldChecks) {
      const last = reach.get(p.paidFromAccountId);
      if (!last || last < addDays(p.date, 60) || matched.has(p.entryId) || ticked.has(p.entryId)) continue;
      const facts = { check: p.checkNumber ?? "", payee: p.name, amount: dollars(p.cents), day: shortDay(p.date), days: String(daysBetween(p.date, today)) };
      out.push({
        subjectKey: `uncashed_check:${p.moneyOutId}`, flag: "uncashed_check", title: "A check has not been cashed", entries: [ref(p)], facts,
        detail: `Check ${facts.check ? `${facts.check} ` : ""}to ${facts.payee} for ${facts.amount}, written ${facts.day}, has not shown up at the bank in ${facts.days} days. It may be lost, or still in a drawer.`,
      });
    }
  }

  // A fund restricted by donors below zero today.
  const settings = await db.selectFrom("acctSettings").select(["cutoverDate", "generalFundId"]).where("churchId", "=", churchId).executeTakeFirst();
  if (settings?.generalFundId && (!settings.cutoverDate || String(settings.cutoverDate).slice(0, 10) <= today)) {
    const fb = await fundBalances(db, { churchId, from: today, to: today });
    for (const f of fb.funds) {
      if (f.restriction !== "with_donor" || f.closingCents >= 0) continue;
      const facts = { fund: f.name, balance: dollars(f.closingCents) };
      out.push({
        subjectKey: `restricted_below_zero:${f.fundId}:${monthOf(today)}`, flag: "restricted_below_zero", title: "A restricted fund is below zero", entries: [], facts,
        detail: `${facts.fund} is at ${facts.balance}. More was spent from it than donors gave to it, so the difference came out of other funds.`,
      });
    }
  }
  return out;
}
