import type { Kysely } from "kysely";
import type { AccountingDatabase } from "./core/db/types.js";
import { loggedSuggestions } from "./core/smart/log.js";
import { addDays } from "./core/dates.js";
import { choices, examplesFor, namesOf } from "./SmartBookkeeper.js";
import { GUESS_SCHEMA, PROMPT_VERSION, askModel, guessPrompt, parseGuesses, pretendGuess, type GuessInput } from "./SmartGuess.js";

// Replays a church's logged bank-line decisions against the prompt and model as they are now, and
// scores the result against what the treasurer actually chose. It is how a change to the prompt, the
// checks or the model is measured before it goes live: run it before and after, compare the scores.
//
// A case is a sorted bank line whose outcome is in the log (kept as prepared, or changed to something
// else): the truth is what ended up in the books. Each case is asked about again with the church's
// other corrections as examples, never its own, so the answer can't simply be read back.
// It reads the log and the bank lines; it writes nothing, and it prints counts only.

export interface ReplayResult {
  churchId: string;
  model: string;
  promptVersion: string;
  cases: number;
  /** Same category and fund as the treasurer chose. */
  right: number;
  /** Right category, another fund. */
  categoryOnly: number;
  wrong: number;
  noSuggestion: number;
  requests: number;
  /** How the same cases went when they were first prepared: taken as they were, out of those first guessed by the model. */
  atTheTime: { firstGuesses: number; acceptedAsIs: number };
}

export async function replay(db: Kysely<AccountingDatabase>, opts: { churchId: string; today: string; days?: number; pretend: boolean; apiKey?: string; model: string; batch?: number }): Promise<ReplayResult> {
  const { churchId } = opts;
  const log = (await loggedSuggestions(db, { churchId, kinds: ["sort"], since: addDays(opts.today, -(opts.days ?? 90)) }))
    .filter((s) => (s.outcome === "accepted" || s.outcome === "changed") && typeof s.suggestion.bankTxnId === "string" && typeof s.suggestion.payee === "string");
  const out: ReplayResult = {
    churchId,
    model: opts.pretend ? "pretend" : opts.model,
    promptVersion: PROMPT_VERSION,
    cases: 0,
    right: 0,
    categoryOnly: 0,
    wrong: 0,
    noSuggestion: 0,
    requests: 0,
    atTheTime: { firstGuesses: log.filter((s) => s.source === "ai").length, acceptedAsIs: log.filter((s) => s.source === "ai" && s.outcome === "accepted").length }
  };
  if (!log.length) return out;
  const settings = await db.selectFrom("acctSettings").select("generalFundId").where("churchId", "=", churchId).executeTakeFirst();
  const [accounts, funds, txns] = await Promise.all([
    db.selectFrom("acctAccounts").select(["id", "name", "type", "active", "systemRole"]).where("churchId", "=", churchId).orderBy("sort").execute(),
    db.selectFrom("acctFunds").select(["id", "name", "restriction", "active"]).where("churchId", "=", churchId).orderBy("name").execute(),
    db.selectFrom("acctBankTxns").select(["id", "description", "amountCents"]).where("churchId", "=", churchId).where("id", "in", log.map((s) => s.suggestion.bankTxnId as string)).execute()
  ]);
  const names = namesOf(accounts, funds, settings?.generalFundId ?? "");
  const lists = choices(names);
  const allExamples = await examplesFor({ db, churchId }, names);
  // One case per payee (the latest), so a payee paid every month does not count twelve times.
  const byPayee = new Map(log.map((s) => [s.suggestion.payee as string, s]));
  const cases = [...byPayee.values()].flatMap((s) => {
    const t = txns.find((x) => x.id === s.suggestion.bankTxnId);
    const truth = (s.outcome === "changed" ? s.changedTo : s.suggestion) as { accountId?: string; fundId?: string } | null;
    return t && truth?.accountId && truth.fundId ? [{ payee: (s.suggestion.payee as string).slice(1), line: { description: t.description, amountCents: Number(t.amountCents) }, accountId: truth.accountId, fundId: truth.fundId }] : [];
  });
  const size = Math.max(1, opts.batch ?? 40);
  for (let i = 0; i < cases.length; i += size) {
    const batch = cases.slice(i, i + size);
    const held = new Set(batch.map((c) => c.payee));
    const input: GuessInput = { ...lists, lines: batch.map((c) => c.line), examples: allExamples.filter((e) => !held.has(e.payee)), notes: [] };
    const raw = opts.pretend ? pretendGuess(input) : (await askModel({ apiKey: opts.apiKey ?? "", model: opts.model, prompt: guessPrompt(input), schema: GUESS_SCHEMA, effort: "low" })).raw;
    out.requests++;
    const { guesses } = parseGuesses(raw, input);
    for (const [n, c] of batch.entries()) {
      const g = guesses[n];
      out.cases++;
      if (!g) out.noSuggestion++;
      else if (g.accountId === c.accountId && g.fundId === c.fundId) out.right++;
      else if (g.accountId === c.accountId) out.categoryOnly++;
      else out.wrong++;
    }
  }
  return out;
}

const pct = (n: number, of: number) => (of ? `${Math.round((100 * n) / of)}%` : "n/a");

/** The score as printed by tools/smart-replay.ts. No payee names, no amounts. */
export function replayReport(r: ReplayResult): string {
  return [
    `Church ${r.churchId}: ${r.cases} payee${r.cases === 1 ? "" : "s"} replayed with ${r.model}, prompt ${r.promptVersion}, in ${r.requests} request${r.requests === 1 ? "" : "s"}`,
    `  same category and fund as the treasurer chose: ${r.right} of ${r.cases} (${pct(r.right, r.cases)})`,
    `  right category, another fund:                  ${r.categoryOnly}`,
    `  another category:                              ${r.wrong}`,
    `  no suggestion:                                 ${r.noSuggestion}`,
    `  at the time, first guesses kept as prepared:   ${r.atTheTime.acceptedAsIs} of ${r.atTheTime.firstGuesses} (${pct(r.atTheTime.acceptedAsIs, r.atTheTime.firstGuesses)})`
  ].join("\n");
}
