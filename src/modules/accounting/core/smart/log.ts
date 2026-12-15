// GENERATED from the accounting package (for-his-glory/accounting). Do not edit here:
// change it there, run its tests, then `node scripts/sync-to-api.mjs`.
import type { Kysely } from "kysely";
import type { AccountingDatabase, SmartKind, SmartOutcome, SmartSource } from "../db/types.js";
import { addDays, nowUtc } from "../dates.js";
import { newId } from "../ids.js";
import { fail, ID } from "../money/common.js";

// The Smart plan's suggestion log (docs/whats-left.md step 6b, items 2 and 3). Every suggestion a
// treasurer decides on is written down with what was suggested, how sure we were, the reason shown
// and what they did: took it as it was, changed it (to what), or dismissed it. Rows are never
// changed or removed. The log holds ledger ids, a bank payee key and the reason shown; it never
// holds photo contents or anyone's notes.
//
// Two things are built on it: the score per kind ("How it's doing"), and the church's own recent
// corrections, which go along as examples with that church's next request and no one else's.

type Db = Kysely<AccountingDatabase>;

const KINDS: SmartKind[] = ["sort", "match", "recurring", "flag", "month_end", "board_report", "photo_deposit", "photo_bill"];
const SOURCES: SmartSource[] = ["last_time", "ai", "rule"];
const OUTCOMES: SmartOutcome[] = ["accepted", "changed", "dismissed"];

export interface SuggestionInput {
  churchId: string;
  kind: SmartKind;
  source: SmartSource;
  subjectKey: string;
  /** Ledger ids and keys only: what was suggested and the entries it was worked out from. */
  suggestion: Record<string, unknown>;
  confidence: number;
  reason: string;
  model?: string | null;
  promptVersion?: string | null;
  createdBy: string;
}

export interface LoggedSuggestion {
  id: string;
  kind: SmartKind;
  source: SmartSource;
  subjectKey: string;
  suggestion: Record<string, unknown>;
  confidence: number;
  reason: string;
  model: string | null;
  promptVersion: string | null;
  createdAt: string;
  outcome: SmartOutcome | null;
  changedTo: Record<string, unknown> | null;
  entryId: string | null;
  decidedAt: string | null;
}

const asObject = (v: unknown): Record<string, unknown> => {
  if (typeof v === "string") { try { return asObject(JSON.parse(v)); } catch { return {}; } }
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
};

export async function logSuggestion(db: Db, input: SuggestionInput): Promise<string> {
  if (!ID.test(input.churchId)) fail("BAD_ID", "churchId must be an 11-character id");
  if (!KINDS.includes(input.kind)) fail("BAD_INPUT", "unknown kind of suggestion");
  if (!SOURCES.includes(input.source)) fail("BAD_INPUT", "unknown source of suggestion");
  const subjectKey = String(input.subjectKey ?? "");
  if (!subjectKey || subjectKey.length > 120) fail("BAD_INPUT", "subjectKey is 1 to 120 characters");
  const confidence = Math.max(0, Math.min(100, Math.round(Number(input.confidence) || 0)));
  const id = newId();
  await db.insertInto("acctSmartSuggestions").values({
    id, churchId: input.churchId, kind: input.kind, source: input.source, subjectKey,
    suggestion: JSON.stringify(input.suggestion ?? {}), confidence, reason: String(input.reason ?? "").slice(0, 500),
    model: input.model ? String(input.model).slice(0, 60) : null, promptVersion: input.promptVersion ? String(input.promptVersion).slice(0, 20) : null,
    createdBy: String(input.createdBy || "system").slice(0, 100), createdAt: nowUtc(),
  }).execute();
  return id;
}

/** What the treasurer did. One outcome per suggestion: a second one is refused. */
export async function logOutcome(db: Db, input: {
  churchId: string; suggestionId: string; outcome: SmartOutcome; changedTo?: Record<string, unknown> | null; entryId?: string | null; decidedBy: string;
}): Promise<void> {
  if (!OUTCOMES.includes(input.outcome)) fail("BAD_INPUT", "outcome is accepted, changed or dismissed");
  const s = await db.selectFrom("acctSmartSuggestions").select("id").where("id", "=", input.suggestionId).where("churchId", "=", input.churchId).executeTakeFirst();
  if (!s) fail("NOT_FOUND", "no such suggestion");
  const had = await db.selectFrom("acctSmartOutcomes").select("id").where("suggestionId", "=", input.suggestionId).executeTakeFirst();
  if (had) fail("ALREADY_DECIDED", "this suggestion already has an outcome");
  await db.insertInto("acctSmartOutcomes").values({
    id: newId(), churchId: input.churchId, suggestionId: input.suggestionId, outcome: input.outcome,
    changedTo: input.changedTo ? JSON.stringify(input.changedTo) : null, entryId: input.entryId ?? null,
    decidedBy: String(input.decidedBy || "system").slice(0, 100), decidedAt: nowUtc(),
  }).execute();
}

/** A suggestion and its outcome in one go, for the ones only written down once the treasurer decides. */
export async function logDecision(db: Db, input: SuggestionInput & { outcome: SmartOutcome; changedTo?: Record<string, unknown> | null; entryId?: string | null }): Promise<string> {
  const id = await logSuggestion(db, input);
  await logOutcome(db, { churchId: input.churchId, suggestionId: id, outcome: input.outcome, changedTo: input.changedTo, entryId: input.entryId, decidedBy: input.createdBy });
  return id;
}

/** The church's logged suggestions since a day (newest last), each with its outcome if it has one. */
export async function loggedSuggestions(db: Db, input: { churchId: string; since?: string; kinds?: SmartKind[] }): Promise<LoggedSuggestion[]> {
  let q = db.selectFrom("acctSmartSuggestions as s").leftJoin("acctSmartOutcomes as o", "o.suggestionId", "s.id")
    .select(["s.id", "s.kind", "s.source", "s.subjectKey", "s.suggestion", "s.confidence", "s.reason", "s.model", "s.promptVersion", "s.createdAt", "o.outcome", "o.changedTo", "o.entryId", "o.decidedAt"])
    .where("s.churchId", "=", input.churchId);
  if (input.since) q = q.where("s.createdAt", ">=", `${input.since} 00:00:00.000`);
  if (input.kinds?.length) q = q.where("s.kind", "in", input.kinds);
  const rows = await q.orderBy("s.createdAt").orderBy("s.id").execute();
  return rows.map((r) => ({
    id: r.id, kind: r.kind, source: r.source, subjectKey: r.subjectKey, suggestion: asObject(r.suggestion), confidence: Number(r.confidence), reason: r.reason,
    model: r.model, promptVersion: r.promptVersion, createdAt: r.createdAt, outcome: r.outcome ?? null,
    changedTo: r.changedTo == null ? null : asObject(r.changedTo), entryId: r.entryId ?? null, decidedAt: r.decidedAt ?? null,
  }));
}

export interface ScoreRow {
  /** sort_last_time, sort_ai, match, recurring, flag, photo. */
  key: string;
  decided: number;
  accepted: number;
  changed: number;
  dismissed: number;
  /** Accepted as it was, out of everything decided; null when nothing was decided. */
  rate: number | null;
}

const SCORE_KEYS = ["sort_last_time", "sort_ai", "match", "recurring", "flag", "photo"];

export function scoreKey(kind: SmartKind, source: SmartSource): string | null {
  if (kind === "sort") return source === "ai" ? "sort_ai" : "sort_last_time";
  if (kind === "photo_deposit" || kind === "photo_bill") return "photo";
  return kind === "match" || kind === "recurring" || kind === "flag" ? kind : null;
}

/** Accepted-as-is rate per kind for outcomes decided in the last `days` days, counted through `today`. */
export async function scores(db: Db, input: { churchId: string; days: number; today: string }): Promise<ScoreRow[]> {
  const from = `${addDays(input.today, -Math.max(1, Math.round(input.days)) + 1)} 00:00:00.000`;
  const rows = await db.selectFrom("acctSmartOutcomes as o").innerJoin("acctSmartSuggestions as s", "s.id", "o.suggestionId")
    .select(["s.kind", "s.source", "o.outcome", (eb) => eb.fn.countAll<string>().as("n")])
    .where("o.churchId", "=", input.churchId).where("o.decidedAt", ">=", from).where("o.decidedAt", "<", `${addDays(input.today, 2)} 00:00:00.000`)
    .groupBy(["s.kind", "s.source", "o.outcome"]).execute();
  const out = new Map<string, ScoreRow>(SCORE_KEYS.map((key) => [key, { key, decided: 0, accepted: 0, changed: 0, dismissed: 0, rate: null as number | null }]));
  for (const r of rows) {
    const key = scoreKey(r.kind, r.source);
    const row = key ? out.get(key) : undefined;
    if (!row) continue;
    row[r.outcome] += Number(r.n);
    row.decided += Number(r.n);
  }
  for (const row of out.values()) row.rate = row.decided ? row.accepted / row.decided : null;
  return [...out.values()];
}

export interface Correction { payee: string; moneyIn: boolean; accountId: string; fundId: string; was: { accountId: string; fundId: string } | null }

/**
 * This church's latest decisions on sorted bank lines, newest first: what the treasurer chose for a
 * payee, and what had been suggested when they changed it. These go along as examples with the
 * church's next request. Only this church's rows are ever read.
 */
export async function recentCorrections(db: Db, input: { churchId: string; limit?: number }): Promise<Correction[]> {
  const rows = await db.selectFrom("acctSmartOutcomes as o").innerJoin("acctSmartSuggestions as s", "s.id", "o.suggestionId")
    .select(["s.suggestion", "o.outcome", "o.changedTo"])
    .where("o.churchId", "=", input.churchId).where("s.churchId", "=", input.churchId).where("s.kind", "=", "sort").where("o.outcome", "in", ["accepted", "changed"])
    .orderBy("o.decidedAt", "desc").orderBy("o.id", "desc").limit(200).execute();
  const out: Correction[] = [];
  const seen = new Set<string>();
  for (const r of rows) {
    const s = asObject(r.suggestion);
    const to = r.outcome === "changed" ? asObject(r.changedTo) : s;
    const payee = typeof s.payee === "string" ? s.payee : "";
    const accountId = typeof to.accountId === "string" ? to.accountId : "";
    const fundId = typeof to.fundId === "string" ? to.fundId : "";
    if (!payee || !accountId || !fundId || seen.has(payee)) continue;
    seen.add(payee);
    out.push({
      payee: payee.slice(1), moneyIn: payee.startsWith("+"), accountId, fundId,
      was: r.outcome === "changed" && typeof s.accountId === "string" && typeof s.fundId === "string" ? { accountId: s.accountId, fundId: s.fundId } : null,
    });
    if (out.length >= (input.limit ?? 20)) break;
  }
  return out;
}

export async function logRequest(db: Db, input: {
  churchId: string; day: string; purpose: string; model: string; promptVersion: string; inputTokens?: number; outputTokens?: number; examplesSent?: number; ok: boolean;
}): Promise<void> {
  const n = (v: unknown) => Math.max(0, Math.min(4_000_000_000, Math.round(Number(v) || 0)));
  await db.insertInto("acctSmartRequests").values({
    id: newId(), churchId: input.churchId, day: input.day, purpose: input.purpose.slice(0, 30), model: input.model.slice(0, 60), promptVersion: input.promptVersion.slice(0, 20),
    inputTokens: n(input.inputTokens), outputTokens: n(input.outputTokens), examplesSent: Math.min(65_000, n(input.examplesSent)), ok: input.ok ? 1 : 0, at: nowUtc(),
  }).execute();
}

/** Requests this church has sent on a day, whether they worked or not: the daily limit counts them all. */
export async function requestsOn(db: Db, input: { churchId: string; day: string }): Promise<number> {
  const r = await db.selectFrom("acctSmartRequests").select((eb) => eb.fn.countAll<string>().as("n")).where("churchId", "=", input.churchId).where("day", "=", input.day).executeTakeFirstOrThrow();
  return Number(r.n);
}

/** Tokens used since a day, for working out what the feature costs a church. */
export async function tokensSince(db: Db, input: { churchId: string; since: string }) {
  const r = await db.selectFrom("acctSmartRequests")
    .select((eb) => [eb.fn.countAll<string>().as("n"), eb.fn.sum<string>("inputTokens").as("i"), eb.fn.sum<string>("outputTokens").as("o")])
    .where("churchId", "=", input.churchId).where("day", ">=", input.since).executeTakeFirstOrThrow();
  return { requests: Number(r.n), inputTokens: Number(r.i ?? 0), outputTokens: Number(r.o ?? 0) };
}
