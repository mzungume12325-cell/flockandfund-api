import { LedgerError } from "./core/errors.js";
import { churchToday } from "./core/close/monthClose.js";
import { addDays } from "./core/dates.js";
import { flags, openLines, recurringBills, shortDay, type EntryRef, type Flag, type OpenLine, type RecurringBill } from "./core/smart/detect.js";
import { logDecision, logOutcome, logRequest, logSuggestion, loggedSuggestions, recentCorrections, requestsOn, scores, tokensSince, type LoggedSuggestion } from "./core/smart/log.js";
import { allowedNumbers, boardDraftFacts, money, monthFacts, type MonthFacts } from "./core/smart/month.js";
import type { SmartKind } from "./core/db/types.js";
import * as svc from "./AccountingService.js";
import type { Ctx } from "./AccountingService.js";
import { DEFAULT_SMART_MODEL, smartSwitch } from "./SmartRead.js";
import { GUESS_SCHEMA, PROMPT_VERSION, WORDING_SCHEMA, askModel, guessPrompt, parseGuesses, parseWording, pretendGuess, wordingPrompt, type GuessInput, type Usage } from "./SmartGuess.js";

// Flock & Fund Smart plan, the bookkeeper: "Prepared for you" (Figma page "Smart: bookkeeper", 151:2).
//
// One list of routine bookkeeping, prepared for the treasurer to check:
//   - bank lines sorted the same as last time, or with a first guess for a payee not seen before;
//   - bank lines matched to an entry the books already have;
//   - monthly bills not seen yet this month;
//   - things worth a second look.
// plus a month-end check in plain words and a board report draft.
//
// THE RULE: nothing here adds to the books by itself. Approving runs the same code as the Bank page's
// own buttons, as the person who clicked, with the same checks. Everything except the first guesses and
// some wording is worked out from the ledger by fixed rules; every suggestion says why and names the
// entries it used. What the treasurer does with each one is written to an append-only log, which is
// how the feature is scored and how a church's own corrections come back as examples next time.
//
// Off (503 SMART_OFF) unless the same switch as fill-from-a-photo is on (SmartRead.ts). The whole list
// is part of the Smart plan; the Bank page's own "same as last time" does not depend on it.

const fail = (code: string, message: string): never => { throw new LedgerError(code, message); };
const str = (v: unknown) => (typeof v === "string" ? v : "");
const OFF = "Prepared for you is part of the Smart plan, which this church hasn't switched on";

/** Requests to the model a church may make in a day (SMART_DAILY_LIMIT, default 12). A month-end check and a board report count too. */
export function dailyLimit(env: Record<string, string | undefined> = process.env): number {
  const text = (env.SMART_DAILY_LIMIT ?? "").trim();
  const n = text ? Number(text) : NaN;
  return Number.isInteger(n) && n >= 0 && n <= 1000 ? n : 12;
}

function requireOn(ctx: Ctx) {
  const s = smartSwitch(ctx.churchId);
  if (!s.on) fail("SMART_OFF", OFF);
  return s;
}

export interface Item {
  /** Also the key in the log: sort:<bank line>, match:<bank line>, recurring:<payee>:<month>, <flag>:<ids>. */
  id: string;
  kind: "sort" | "match" | "recurring" | "flag";
  source: "last_time" | "ai" | "rule";
  date: string | null;
  title: string;
  amountCents: number | null;
  /** 0 to 100. */
  confidence: number;
  /** Why, as shown and as logged. */
  reason: string;
  /** The entries it was worked out from. */
  entries: EntryRef[];
  bankTxnId?: string;
  bankAccountId?: string;
  accountId?: string;
  fundId?: string;
  accountName?: string;
  fundName?: string;
  match?: { entryId: string | null; cutoverItemId: string | null; number: number | null; date: string; memo: string | null };
  payeeId?: string | null;
  flag?: Flag["flag"];
  /** True when the wording was written for us; the sentence underneath is still ours. */
  worded?: boolean;
}

export interface Built {
  today: string;
  items: Item[];
  /** Bank lines waiting with nothing prepared: they are on the Bank page as always. */
  unprepared: number;
  lines: OpenLine[];
  bills: RecurringBill[];
  flagList: Flag[];
  log: LoggedSuggestion[];
  names: { account: Map<string, { name: string; type: string; active: boolean; role: string | null }>; fund: Map<string, { name: string; restricted: boolean; active: boolean; general: boolean }> };
  /** Payees with no earlier choice and no answer yet: what a prepare would ask about. */
  toGuess: OpenLine[];
}

const titleCase = (s: string) => s.toLowerCase().replace(/\b[a-z]/g, (c) => c.toUpperCase());
const list = (xs: string[]) => (xs.length <= 1 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`);
const ordinal = (n: number) => `${n}${n % 10 === 1 && n !== 11 ? "st" : n % 10 === 2 && n !== 12 ? "nd" : n % 10 === 3 && n !== 13 ? "rd" : "th"}`;
const MONTHS = [
  "January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"
];
const latest = <T extends { subjectKey: string }>(rows: T[], key: (r: T) => string) => { const m = new Map<string, T>(); for (const r of rows) m.set(key(r), r); return m; };

export function namesOf(
  accounts: { id: string; name: string; type: string; active: number; systemRole: string | null }[],
  funds: { id: string; name: string; restriction: string; active: number }[],
  generalFundId: string
): Built["names"] {
  return {
    account: new Map(accounts.map((a) => [a.id, { name: a.name, type: a.type, active: !!Number(a.active), role: a.systemRole }])),
    fund: new Map(funds.map((f) => [f.id, { name: f.name, restricted: f.restriction === "with_donor", active: !!Number(f.active), general: f.id === generalFundId }]))
  };
}

async function build(ctx: Ctx): Promise<Built> {
  const settings = await ctx.db.selectFrom("acctSettings").select(["timeZone", "generalFundId"]).where("churchId", "=", ctx.churchId).executeTakeFirst();
  if (!settings?.generalFundId) fail("CHURCH_NOT_SET_UP", "church has no accounting set up");
  const today = churchToday(settings!.timeZone);
  const q = { churchId: ctx.churchId };
  const [lines, bills, flagList, log, accounts, funds] = await Promise.all([
    openLines(ctx.db, q),
    recurringBills(ctx.db, { ...q, today }),
    flags(ctx.db, { ...q, today }),
    loggedSuggestions(ctx.db, { ...q, since: addDays(today, -120), kinds: ["sort", "match", "recurring", "flag"] }),
    ctx.db.selectFrom("acctAccounts").select(["id", "name", "type", "active", "systemRole"]).where("churchId", "=", ctx.churchId).orderBy("sort").execute(),
    ctx.db.selectFrom("acctFunds").select(["id", "name", "restriction", "active"]).where("churchId", "=", ctx.churchId).orderBy("name").execute()
  ]);
  const names = namesOf(accounts, funds, settings!.generalFundId!);
  const dismissed = new Set(log.filter((s) => s.outcome === "dismissed").map((s) => `${s.kind}|${s.subjectKey}`));
  const hidden = (kind: SmartKind, key: string) => dismissed.has(`${kind}|${key}`);
  // The latest answer per payee: a first guess, or "no suggestion" (asked once, not asked again).
  const answers = latest(log.filter((s) => s.kind === "sort" && s.source === "ai" && typeof s.suggestion.payee === "string"), (s) => s.suggestion.payee as string);
  const worded = latest(log.filter((s) => s.kind === "flag"), (s) => s.subjectKey);
  const usable = (accountId: unknown, fundId: unknown) => typeof accountId === "string" && typeof fundId === "string" && !!names.account.get(accountId)?.active && !!names.fund.get(fundId)?.active;

  const items: Item[] = [];
  const toGuess: OpenLine[] = [];
  let unprepared = 0;
  for (const l of lines) {
    const base = { date: l.date, title: l.description, amountCents: l.amountCents, bankTxnId: l.bankTxnId, bankAccountId: l.bankAccountId };
    if (l.match && !hidden("match", `match:${l.bankTxnId}`)) {
      const m = l.match;
      const what = m.number ? `entry #${m.number}` : `the ${m.checkNumber ? `check ${m.checkNumber}` : "item"} from before the books started`;
      const gap = m.daysApart === 0 ? "the same day" : `${m.daysApart} day${m.daysApart === 1 ? "" : "s"} ${m.date < l.date ? "earlier" : "later"}`;
      const reason = (m.rule === "check" ? `Same amount and check number as ${what}.` : `Same amount as ${what}, dated ${shortDay(m.date)} (${gap}).`)
        + (m.others ? ` It is the nearest of ${m.others + 1} that fit.` : "") + " A match adds nothing new to the books.";
      items.push({
        ...base,
        id: `match:${l.bankTxnId}`,
        kind: "match",
        source: "rule",
        confidence: m.rule === "check" ? 95 : m.others ? 60 : 85,
        reason,
        entries: m.entryId && m.number ? [{ entryId: m.entryId, number: m.number, date: m.date }] : [],
        match: { entryId: m.entryId, cutoverItemId: m.cutoverItemId, number: m.number, date: m.date, memo: m.memo }
      });
      continue;
    }
    if (hidden("sort", `sort:${l.bankTxnId}`)) continue;
    const withNames = (accountId: string, fundId: string) => ({ accountId, fundId, accountName: names.account.get(accountId)!.name, fundName: names.fund.get(fundId)!.name });
    if (l.past && usable(l.past.accountId, l.past.fundId)) {
      const p = l.past;
      const n = withNames(p.accountId, p.fundId);
      const reason = `You put ${titleCase(l.payee.slice(1))} in ${n.accountName}, ${n.fundName} ${p.times === 1 ? "once" : `${p.times} times`}. `
        + `${p.entries.length === 1 ? "That was entry" : `Last ${p.entries.length === 2 ? "two" : "three"}: entries`} ${list([...p.entries].reverse().map((e) => `#${e.number}`))}.`;
      items.push({ ...base, ...n, id: `sort:${l.bankTxnId}`, kind: "sort", source: "last_time", confidence: Math.min(95, 70 + 5 * p.times), reason, entries: p.entries });
      continue;
    }
    const a = l.payee ? answers.get(l.payee) : undefined;
    if (a && a.suggestion.none !== true && usable(a.suggestion.accountId, a.suggestion.fundId) && a.outcome !== "dismissed") {
      const n = withNames(a.suggestion.accountId as string, a.suggestion.fundId as string);
      items.push({ ...base, ...n, id: `sort:${l.bankTxnId}`, kind: "sort", source: "ai", confidence: a.confidence, reason: a.reason, entries: [] });
      continue;
    }
    unprepared++;
    if (l.payee && !a && !toGuess.some((x) => x.payee === l.payee)) toGuess.push(l);
  }
  for (const b of bills) {
    if (hidden("recurring", b.subjectKey)) continue;
    const reason = `${b.name} is usually paid around the ${ordinal(b.usualDay)}, about ${money(b.usualCents)}. Nothing has been recorded for ${MONTHS[Number(today.slice(5, 7)) - 1]} yet.`;
    items.push({
      id: b.subjectKey,
      kind: "recurring",
      source: "rule",
      date: null,
      title: b.name,
      amountCents: b.usualCents,
      confidence: b.monthsSeen >= 4 ? 90 : 75,
      reason,
      entries: b.entries,
      accountId: b.accountId,
      fundId: b.fundId,
      accountName: names.account.get(b.accountId)?.name,
      fundName: names.fund.get(b.fundId)?.name,
      payeeId: b.payeeId
    });
  }
  for (const f of flagList) {
    if (hidden("flag", f.subjectKey)) continue;
    const text = worded.get(f.subjectKey)?.suggestion.wording;
    items.push({
      id: f.subjectKey,
      kind: "flag",
      source: "rule",
      date: f.entries[0]?.date ?? null,
      title: f.title,
      amountCents: null,
      confidence: 100,
      reason: typeof text === "string" && text ? text : f.detail,
      worded: typeof text === "string" && !!text,
      entries: f.entries,
      flag: f.flag
    });
  }
  return { today, items, unprepared, lines, bills, flagList, log, names, toGuess };
}

const SCORE_LABELS: Record<string, string> = { sort_last_time: "Bank lines sorted", sort_ai: "First guesses", match: "Matches", recurring: "Bills noticed", flag: "Worth a look", photo: "Photos read" };

async function scoreCard(ctx: Ctx, today: string) {
  const [d30, d90] = await Promise.all([30, 90].map((days) => scores(ctx.db, { churchId: ctx.churchId, days, today })));
  const rows = (xs: typeof d30) => xs.map((r) => ({ ...r, label: SCORE_LABELS[r.key] ?? r.key }));
  return { days30: rows(d30), days90: rows(d90) };
}

/** The list: everything prepared and waiting, with the score card. Reads only. */
export async function prepared(ctx: Ctx) {
  requireOn(ctx);
  const b = await build(ctx);
  const sent = await ctx.db.selectFrom("acctSmartRequests").select(["examplesSent", "at"]).where("churchId", "=", ctx.churchId).where("purpose", "=", "sort").where("ok", "=", 1)
    .orderBy("at", "desc").limit(1).executeTakeFirst();
  return {
    today: b.today,
    items: b.items,
    waiting: b.items.length,
    unprepared: b.unprepared,
    toGuess: b.toGuess.length,
    scores: await scoreCard(ctx, b.today),
    learning: { examplesLastSent: sent ? Number(sent.examplesSent) : null, requestsToday: await requestsOn(ctx.db, { churchId: ctx.churchId, day: b.today }), dailyLimit: dailyLimit() }
  };
}

/** For the side menu's badge. Never an error for a church without the Smart plan. */
export async function preparedCount(ctx: Ctx) {
  if (!smartSwitch(ctx.churchId).on) return { on: false, waiting: 0 };
  try { return { on: true, waiting: (await build(ctx)).items.length }; } catch (e) { if (e instanceof LedgerError) return { on: true, waiting: 0 }; throw e; }
}

// What the pretend model was last sent, per church: local checks read it to see that corrections went along. Memory only.
const lastPretendPrompt = new Map<string, { prompt: string; examples: GuessInput["examples"] }>();
/** Only where the pretend model runs (dev and test): what was sent last time. */
export function lastRequest(ctx: Ctx) {
  if (!requireOn(ctx).pretend) fail("NOT_FOUND", "no such page");
  return Promise.resolve(lastPretendPrompt.get(ctx.churchId) ?? { prompt: "", examples: [] });
}

async function ask(ctx: Ctx, today: string, purpose: string, examplesSent: number, run: (apiKey: string, model: string) => Promise<{ raw: unknown; usage: Usage }>): Promise<{ raw: unknown; model: string } | "limited" | "failed"> {
  if (await requestsOn(ctx.db, { churchId: ctx.churchId, day: today }) >= dailyLimit()) return "limited";
  // The log says truthfully what answered: the pretend model on a dev machine, never a real model's name.
  const model = smartSwitch(ctx.churchId).pretend ? "pretend" : process.env.SMART_MODEL || DEFAULT_SMART_MODEL;
  const record = (ok: boolean, usage?: Usage) => logRequest(ctx.db, { churchId: ctx.churchId, day: today, purpose, model, promptVersion: PROMPT_VERSION, examplesSent, ok, ...usage });
  try {
    const { raw, usage } = await run(process.env.ANTHROPIC_API_KEY as string, model);
    await record(raw !== null, usage);
    return raw === null ? "failed" : { raw, model };
  } catch (e) {
    // Only what kind of error: a request holds payee names and amounts, an error may echo them.
    const err = e as { name?: string; status?: number };
    console.error(`[accounting] bookkeeper ${purpose} request failed:`, { name: err?.name, status: err?.status });
    await record(false);
    return "failed";
  }
}

/** This church's own latest choices, as the examples that go with its next request. */
export async function examplesFor(ctx: Pick<Ctx, "db" | "churchId">, names: Built["names"]): Promise<GuessInput["examples"]> {
  const corrections = await recentCorrections(ctx.db, { churchId: ctx.churchId, limit: 20 });
  const out: GuessInput["examples"] = [];
  for (const c of corrections) {
    const account = names.account.get(c.accountId), fund = names.fund.get(c.fundId);
    if (!account?.active || !fund?.active) continue;
    const was = c.was && c.was.accountId !== c.accountId ? names.account.get(c.was.accountId)?.name : undefined;
    out.push({ payee: c.payee, moneyIn: c.moneyIn, account: account.name, fund: fund.name, ...(was ? { insteadOf: was } : {}) });
  }
  return out;
}

/** The lists a guess may pick from: the church's live income and expense categories (never a system account) and its live funds, the general fund first. */
export function choices(names: Built["names"]) {
  const accounts = [...names.account].filter(([, a]) => a.active && !a.role && (a.type === "income" || a.type === "expense")).map(([id, a]) => ({ id, name: a.name, type: a.type }));
  const funds = [...names.fund].filter(([, f]) => f.active).sort((a, b) => Number(b[1].general) - Number(a[1].general)).map(([id, f]) => ({ id, name: f.name, restricted: f.restricted }));
  return { accounts, funds };
}

/**
 * Get the list ready (called when the treasurer opens it, and after a bank import):
 *  - write down the bills and things-worth-a-look now showing, so their outcome can be told later;
 *  - close the ones that have gone away since (the bill was paid, the duplicate voided) as dealt with,
 *    and the first guesses the treasurer has since sorted on the Bank page as accepted or changed;
 *  - ask the model once, in one request, about payees it has not been asked about before and for the
 *    wording of new things worth a look. Not asked when there is nothing new or the daily limit is reached.
 * Adds nothing to the books.
 */
export async function prepare(ctx: Ctx) {
  const s = requireOn(ctx);
  const b = await build(ctx);
  const undecided = b.log.filter((x) => !x.outcome);

  // Things that went away since they were shown.
  const showing = new Set([...b.bills.map((x) => `recurring|${x.subjectKey}`), ...b.flagList.map((x) => `flag|${x.subjectKey}`)]);
  for (const x of undecided) {
    if ((x.kind === "recurring" || x.kind === "flag") && !showing.has(`${x.kind}|${x.subjectKey}`)) {
      await logOutcome(ctx.db, { churchId: ctx.churchId, suggestionId: x.id, outcome: "accepted", decidedBy: "system: no longer found" });
    }
  }
  // First guesses the treasurer sorted somewhere else.
  const guessed = undecided.filter((x) => x.kind === "sort" && x.source === "ai" && x.suggestion.none !== true && typeof x.suggestion.bankTxnId === "string");
  if (guessed.length) {
    const rows = await ctx.db.selectFrom("acctJournalEntries as e").innerJoin("acctJournalLines as l", "l.entryId", "e.id").innerJoin("acctBankTxns as t", "t.id", "e.sourceId")
      .innerJoin("acctBankAccounts as k", "k.id", "t.bankAccountId").leftJoin("acctJournalEntries as r", "r.reversesEntryId", "e.id")
      .select(["e.id", "e.sourceId", "l.accountId", "l.fundId"])
      .where("e.churchId", "=", ctx.churchId).where("e.sourceType", "=", "bank_line").where("e.sourceId", "in", guessed.map((x) => x.suggestion.bankTxnId as string))
      .where("r.id", "is", null).whereRef("l.accountId", "!=", "k.accountId").execute();
    for (const x of guessed) {
      const row = rows.find((r) => r.sourceId === x.suggestion.bankTxnId);
      if (!row) continue;
      const same = row.accountId === x.suggestion.accountId && row.fundId === x.suggestion.fundId;
      await logOutcome(ctx.db, { churchId: ctx.churchId, suggestionId: x.id, outcome: same ? "accepted" : "changed", changedTo: same ? null : { accountId: row.accountId, fundId: row.fundId }, entryId: row.id, decidedBy: "system: sorted on the Bank page" });
    }
  }

  // Already written down once (whatever came of it): not written down again while it keeps showing.
  const known = new Set(b.log.map((x) => `${x.kind}|${x.subjectKey}`));
  const newBills = b.bills.filter((x) => !known.has(`recurring|${x.subjectKey}`));
  const newFlags = b.flagList.filter((x) => !known.has(`flag|${x.subjectKey}`));
  const toGuess = b.toGuess.slice(0, 40);

  let asked = false, limited = false, failed = false, guesses = 0;
  let wording: (string | null)[] = newFlags.map((): null => null);
  let model: string | null = null;
  if (toGuess.length || newFlags.length) {
    const input: GuessInput = {
      ...choices(b.names),
      lines: toGuess.map((l) => ({ description: l.description, amountCents: l.amountCents })),
      examples: toGuess.length ? await examplesFor(ctx, b.names) : [],
      notes: newFlags.map((f) => ({ title: f.title, sentence: f.detail, facts: f.facts }))
    };
    const prompt = guessPrompt(input);
    if (s.pretend) lastPretendPrompt.set(ctx.churchId, { prompt, examples: input.examples });
    const answer = await ask(ctx, b.today, "sort", input.examples.length, async (apiKey, m) => (
      s.pretend ? { raw: pretendGuess(input), usage: { inputTokens: 0, outputTokens: 0 } } : askModel({ apiKey, model: m, prompt, schema: GUESS_SCHEMA, effort: "low" })
    ));
    asked = answer !== "limited";
    limited = answer === "limited";
    failed = answer === "failed";
    if (typeof answer === "object") {
      model = s.pretend ? "pretend" : answer.model;
      const parsed = parseGuesses(answer.raw, input);
      wording = parsed.notes;
      for (const [i, l] of toGuess.entries()) {
        const g = parsed.guesses[i];
        if (g) guesses++;
        // "No suggestion" is written down too, so the same payee is not asked about on every visit.
        await logSuggestion(ctx.db, {
          churchId: ctx.churchId,
          kind: "sort",
          source: "ai",
          subjectKey: `sort:${l.bankTxnId}`,
          createdBy: ctx.who,
          model,
          promptVersion: PROMPT_VERSION,
          suggestion: g ? { payee: l.payee, bankTxnId: l.bankTxnId, accountId: g.accountId, fundId: g.fundId } : { payee: l.payee, bankTxnId: l.bankTxnId, none: true },
          confidence: g?.confidence ?? 0,
          reason: g?.reason ?? ""
        });
      }
    }
  }
  for (const [i, f] of newFlags.entries()) {
    await logSuggestion(ctx.db, {
      churchId: ctx.churchId,
      kind: "flag",
      source: "rule",
      subjectKey: f.subjectKey,
      createdBy: ctx.who,
      confidence: 100,
      reason: f.detail,
      suggestion: { flag: f.flag, entries: f.entries.map((e) => e.entryId), ...(wording[i] ? { wording: wording[i] } : {}) },
      model: wording[i] ? model : null,
      promptVersion: wording[i] ? PROMPT_VERSION : null
    });
  }
  for (const x of newBills) {
    await logSuggestion(ctx.db, {
      churchId: ctx.churchId,
      kind: "recurring",
      source: "rule",
      subjectKey: x.subjectKey,
      createdBy: ctx.who,
      confidence: x.monthsSeen >= 4 ? 90 : 75,
      reason: `Paid in ${x.monthsSeen} of the 4 months before, around the ${ordinal(x.usualDay)}.`,
      suggestion: { payeeId: x.payeeId, accountId: x.accountId, fundId: x.fundId, entries: x.entries.map((e) => e.entryId) }
    });
  }
  return { asked, limited, failed, guesses, asking: toGuess.length };
}

/** Write the outcome on the suggestion already logged for this item, or log both now. */
async function decide(ctx: Ctx, b: Built, item: Item, outcome: "accepted" | "changed" | "dismissed", extra: { changedTo?: Record<string, unknown> | null; entryId?: string | null; payee?: string } = {}) {
  const open = [...b.log].reverse().find((x) => !x.outcome && x.kind === item.kind && x.subjectKey === item.id && x.suggestion.none !== true);
  if (open) return logOutcome(ctx.db, { churchId: ctx.churchId, suggestionId: open.id, outcome, changedTo: extra.changedTo, entryId: extra.entryId, decidedBy: ctx.who });
  // A bill the treasurer already took up keeps showing until it is paid; taking it up again is not a second outcome.
  if (item.kind === "recurring" && outcome === "accepted" && b.log.some((x) => x.kind === "recurring" && x.subjectKey === item.id)) return;
  const from = item.kind === "sort" && item.source === "ai" ? [...b.log].reverse().find((x) => x.kind === "sort" && x.source === "ai" && x.suggestion.payee === extra.payee) : undefined;
  await logDecision(ctx.db, {
    churchId: ctx.churchId,
    kind: item.kind,
    source: item.source,
    subjectKey: item.id,
    confidence: item.confidence,
    reason: item.reason,
    createdBy: ctx.who,
    model: from?.model ?? null,
    promptVersion: from?.promptVersion ?? null,
    suggestion: {
      ...(extra.payee ? { payee: extra.payee } : {}),
      ...(item.bankTxnId ? { bankTxnId: item.bankTxnId } : {}),
      ...(item.accountId ? { accountId: item.accountId, fundId: item.fundId } : {}),
      ...(item.flag ? { flag: item.flag } : {}),
      entries: item.entries.map((e) => e.entryId)
    },
    outcome,
    changedTo: extra.changedTo,
    entryId: extra.entryId
  });
}

/**
 * Approve one item or several. Each is looked up again in the books first, so only what is really
 * waiting can be approved, then done the ordinary way as this user:
 *  - a sorted line is added to the books with the suggested category and fund, or the ones sent instead;
 *  - a match ties the line to the entry it names;
 *  - a bill only records that the treasurer is taking it up (they fill in Pay a bill themselves).
 * One that the books refuse is reported and the rest carry on.
 */
export async function approve(ctx: Ctx, body: Record<string, unknown>) {
  requireOn(ctx);
  const asks = (Array.isArray(body.items) ? body.items : []).slice(0, 100).map((x) => (x && typeof x === "object" ? (x as Record<string, unknown>) : {}));
  if (!asks.length) fail("BAD_INPUT", "choose something to approve");
  const b = await build(ctx);
  const results: { id: string; ok: boolean; entryNumber?: number; message?: string }[] = [];
  for (const a of asks) {
    const id = str(a.id);
    const item = b.items.find((x) => x.id === id);
    try {
      if (!item) fail("NOT_FOUND", "this is no longer waiting. It may already have been dealt with");
      const it = item as Item;
      const line = b.lines.find((l) => l.bankTxnId === it.bankTxnId);
      if (it.kind === "sort") {
        const accountId = str(a.accountId) || it.accountId!;
        const fundId = str(a.fundId) || it.fundId!;
        await svc.postLine(ctx, it.bankTxnId!, { accountId, fundId });
        const entry = await ctx.db.selectFrom("acctJournalEntries").select(["id", "entryNumber"]).where("churchId", "=", ctx.churchId).where("sourceType", "=", "bank_line")
          .where("sourceId", "=", it.bankTxnId!).orderBy("entryNumber", "desc").executeTakeFirst();
        const same = accountId === it.accountId && fundId === it.fundId;
        await decide(ctx, b, it, same ? "accepted" : "changed", { changedTo: same ? null : { accountId, fundId }, entryId: entry?.id ?? null, payee: line?.payee });
        results.push({ id, ok: true, entryNumber: entry ? Number(entry.entryNumber) : undefined });
      } else if (it.kind === "match") {
        const m = it.match!;
        await svc.matchLine(ctx, it.bankTxnId!, { items: [m.entryId ? { entryId: m.entryId } : { cutoverItemId: m.cutoverItemId }] });
        await decide(ctx, b, it, "accepted", { entryId: m.entryId });
        results.push({ id, ok: true, entryNumber: m.number ?? undefined });
      } else if (it.kind === "recurring") {
        await decide(ctx, b, it, "accepted");
        results.push({ id, ok: true });
      } else fail("BAD_INPUT", "there is nothing to approve here. Open the entries, or mark it fine");
    } catch (e) {
      if (!(e instanceof LedgerError)) throw e;
      results.push({ id, ok: false, message: e.message });
    }
  }
  return { results, approved: results.filter((r) => r.ok).length };
}

/** Not this one: it leaves the list (a bank line stays on the Bank page; a dismissed match is offered for sorting instead). */
export async function dismiss(ctx: Ctx, body: Record<string, unknown>) {
  requireOn(ctx);
  const b = await build(ctx);
  const item = b.items.find((x) => x.id === str(body.id));
  if (!item) return fail("NOT_FOUND", "this is no longer waiting. It may already have been dealt with");
  await decide(ctx, b, item, "dismissed", { payee: b.lines.find((l) => l.bankTxnId === item.bankTxnId)?.payee });
  return {};
}

// ---------- when the month is over ----------

function lastMonth(today: string) {
  const d = new Date(Date.UTC(Number(today.slice(0, 4)), Number(today.slice(5, 7)) - 2, 1));
  return d.toISOString().slice(0, 7);
}

const figureKey = (facts: MonthFacts) => facts.figures.map((f) => `${f.key}=${f.cents}`).join(",").slice(0, 4000);

/** Our own text, or the model's wording of it when that passes the number check. One request per month and set of figures: a second visit reuses the first answer. */
async function worded(ctx: Ctx, kind: "month_end" | "board_report", facts: MonthFacts, ours: string[]) {
  const s = requireOn(ctx);
  const today = await todayFor(ctx);
  const subjectKey = `${kind}:${facts.ym}`;
  const key = figureKey(facts);
  const before = (await loggedSuggestions(ctx.db, { churchId: ctx.churchId, kinds: [kind], since: addDays(today, -400) })).filter((x) => x.subjectKey === subjectKey && x.suggestion.figures === key).pop();
  if (before && Array.isArray(before.suggestion.paragraphs)) return { paragraphs: before.suggestion.paragraphs as string[], by: "smart" as const, suggestionId: before.id };
  if (before) return { paragraphs: ours, by: "figures" as const, suggestionId: before.id };
  const prompt = wordingPrompt(kind, `${facts.monthName} ${facts.year}`, ours, facts.figures);
  const answer = await ask(ctx, today, kind, 0, async (apiKey, model) => (
    s.pretend ? { raw: { paragraphs: ours }, usage: { inputTokens: 0, outputTokens: 0 } }
      : askModel({ apiKey, model, prompt, schema: WORDING_SCHEMA, effort: "medium" })
  ));
  const paragraphs = typeof answer === "object" ? parseWording(answer.raw, allowedNumbers(facts)) : null;
  // The wording is kept so the page reads the same tomorrow; it holds totals and fund names, nothing about people.
  const suggestionId = answer === "limited" ? null : await logSuggestion(ctx.db, {
    churchId: ctx.churchId,
    kind,
    source: paragraphs ? "ai" : "rule",
    subjectKey,
    confidence: paragraphs ? 80 : 100,
    reason: "Written from the month's figures.",
    createdBy: ctx.who,
    model: paragraphs && typeof answer === "object" ? (s.pretend ? "pretend" : answer.model) : null,
    promptVersion: paragraphs ? PROMPT_VERSION : null,
    suggestion: { figures: key, ...(paragraphs ? { paragraphs } : {}) }
  });
  return { paragraphs: paragraphs ?? ours, by: paragraphs ? "smart" as const : "figures" as const, suggestionId };
}

async function todayFor(ctx: Ctx) {
  const settings = await ctx.db.selectFrom("acctSettings").select("timeZone").where("churchId", "=", ctx.churchId).executeTakeFirst();
  if (!settings) fail("CHURCH_NOT_SET_UP", "church has no accounting set up");
  return churchToday(settings!.timeZone);
}

const ym = (v: unknown, today: string) => (/^\d{4}-\d{2}$/.test(str(v)) ? str(v) : lastMonth(today));

/** The month-end check in plain words: what looks different, every figure with where it comes from, and the close review. Reads the books only. */
export async function monthEnd(ctx: Ctx, body: Record<string, unknown>) {
  requireOn(ctx);
  const today = await todayFor(ctx);
  const facts = await monthFacts(ctx.db, { churchId: ctx.churchId, ym: ym(body.month, today) });
  const inShort = await worded(ctx, "month_end", facts, facts.summary);
  const { draft: _draft, ...rest } = facts;
  return { ...rest, inShort: { paragraphs: inShort.paragraphs, by: inShort.by }, ours: facts.summary };
}

/** A board report draft from a closed month. It is text for the treasurer to change and print; nothing is saved as a record. */
export async function boardReport(ctx: Ctx, body: Record<string, unknown>) {
  requireOn(ctx);
  const today = await todayFor(ctx);
  const facts = await boardDraftFacts(ctx.db, { churchId: ctx.churchId, ym: ym(body.month, today) });
  const text = body.fromFigures === true ? { paragraphs: facts.draft, by: "figures" as const, suggestionId: null as string | null } : await worded(ctx, "board_report", facts, facts.draft);
  return {
    ym: facts.ym,
    monthName: facts.monthName,
    year: facts.year,
    to: facts.to,
    lockedThroughDate: facts.lockedThroughDate,
    figures: facts.figures,
    draft: text.paragraphs,
    by: text.by,
    ours: facts.draft,
    allowedNumbers: [...allowedNumbers(facts)],
    suggestionId: text.suggestionId
  };
}

/** The treasurer printed or copied the draft: as it was, or after changing it. Only that fact is kept, never their text. */
export async function boardReportUsed(ctx: Ctx, body: Record<string, unknown>) {
  requireOn(ctx);
  const id = str(body.suggestionId);
  const row = id ? await ctx.db.selectFrom("acctSmartSuggestions as s").leftJoin("acctSmartOutcomes as o", "o.suggestionId", "s.id").select(["s.id", "o.id as decided"])
    .where("s.id", "=", id).where("s.churchId", "=", ctx.churchId).where("s.kind", "=", "board_report").executeTakeFirst() : undefined;
  if (row && !row.decided) await logOutcome(ctx.db, { churchId: ctx.churchId, suggestionId: row.id, outcome: body.changed === true ? "changed" : "accepted", decidedBy: ctx.who });
  return {};
}

// ---------- the photo feature's corrections, in the same log ----------

/**
 * Called when a form filled from a photo is saved: how many of the values read were kept and how many
 * the treasurer changed. Counts only. Nothing from the photo, no names and no amounts are written down.
 */
export async function photoOutcome(ctx: Ctx, body: Record<string, unknown>) {
  requireOn(ctx);
  const kind = body.kind === "bill" ? "photo_bill" : body.kind === "deposit" ? "photo_deposit" : fail("BAD_INPUT", "kind is deposit or bill");
  const count = (v: unknown) => Math.max(0, Math.min(1000, Math.round(Number(v) || 0)));
  const read = count(body.valuesRead), changed = count(body.valuesChanged), unsure = count(body.valuesUnsure);
  const entryId = /^[A-Za-z0-9_-]{11}$/.test(str(body.entryId)) ? str(body.entryId) : null;
  await logDecision(ctx.db, {
    churchId: ctx.churchId,
    kind: kind as SmartKind,
    source: "ai",
    subjectKey: `photo:${entryId ?? Date.now()}`,
    confidence: read ? Math.round(100 * (1 - unsure / read)) : 0,
    reason: "Read from a photo.",
    createdBy: ctx.who,
    model: smartSwitch(ctx.churchId).pretend ? "pretend" : process.env.SMART_MODEL || DEFAULT_SMART_MODEL,
    promptVersion: "photo-1",
    suggestion: { valuesRead: read, valuesUnsure: unsure },
    outcome: changed ? "changed" : "accepted",
    changedTo: changed ? { valuesChanged: changed } : null,
    entryId
  });
  return {};
}

/** What the feature has used in the last 30 days, for the cost. */
export async function usage(ctx: Ctx) {
  requireOn(ctx);
  const today = await todayFor(ctx);
  return { ...(await tokensSince(ctx.db, { churchId: ctx.churchId, since: addDays(today, -29) })), days: 30, dailyLimit: dailyLimit() };
}
