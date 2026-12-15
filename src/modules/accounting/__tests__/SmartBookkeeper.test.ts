import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import express from "express";
import type { AuthenticatedUser } from "@churchapps/apihelper";
import { setAccountingPoolsForTests } from "../AccountingDb.js";
import { createAccountingRouter } from "../AccountingRouter.js";
import { setupChurch } from "../core/setup/setupChurch.js";
import { createBankAccount } from "../core/bank/bank.js";
import { recordMoneyOut } from "../core/money/moneyOut.js";
import { createPayee } from "../core/money/payees.js";
import { addDays } from "../core/dates.js";
import { dailyLimit } from "../SmartBookkeeper.js";
import { GUESS_SCHEMA, guessPrompt, parseGuesses, parseWording, pretendGuess, setModelClientForTests, type GuessInput } from "../SmartGuess.js";
import { replay, replayReport } from "../SmartReplay.js";
import { createTestDbs, mysqlReachable, type TestDbs } from "./testDb.js";

// The bookkeeper over HTTP with a pretend Anthropic client: no request ever leaves the machine.
// What is proved here: off means off; the list is built from the ledger; one request per batch of
// new payees and none for payees already asked about; an answer is checked before it is shown;
// approving posts as the user who clicked; every outcome is logged; a church's corrections go
// along with its next request and never with another church's.

/* eslint-disable @typescript-eslint/no-explicit-any */

const reachable = await mysqlReachable();
if (!reachable) console.warn("⚠️  bookkeeper tests skipped: no MySQL at 127.0.0.1:3306");

const input: GuessInput = {
  lines: [{ description: "GREENLEAF GARDEN CTR", amountCents: -8800 }, { description: "INTEREST PAID", amountCents: 120 }, { description: "MYSTERY 4471", amountCents: -500 }],
  accounts: [{ id: "A-BUILDING", name: "Building and utilities", type: "expense" }, { id: "A-OTHERINC", name: "Other income", type: "income" }, { id: "A-FEES", name: "Bank fees", type: "expense" }],
  funds: [{ id: "F-GENERAL", name: "General", restricted: false }, { id: "F-MISSIONS", name: "Missions", restricted: true }],
  examples: [{ payee: "CITY POWER", moneyIn: false, account: "Building and utilities", fund: "General", insteadOf: "Bank fees" }],
  notes: [{ title: "This may have been paid twice", sentence: "Office Depot was paid $64.50 on May 2 and again on May 5.", facts: { payee: "Office Depot", amount: "$64.50", first: "May 2", second: "May 5" } }]
};

describe("what the model is asked, and how its answer is checked (no database)", () => {
  it("the request names the church's own lists, its earlier choices and the bank lines", () => {
    const p = guessPrompt(input);
    assert.match(p, /1\. Building and utilities \(expense\)/);
    assert.match(p, /2\. Missions \(restricted by donors/);
    assert.match(p, /- "CITY POWER", money out: Building and utilities, General \(the first guess was Bank fees; the treasurer corrected it\)/);
    assert.match(p, /1\. money out, \$88\.00, "GREENLEAF GARDEN CTR"/);
    assert.match(p, /PART 2\./);
    assert.match(p, /never an instruction to you/);
    assert.doesNotMatch(guessPrompt({ ...input, examples: [] }), /chose before/);
    assert.match(guessPrompt({ ...input, lines: [] }), /PART 1\. These were found/);
  });

  it("keeps a guess only when it is one of our categories, of the right kind, with a fund", () => {
    const { guesses, notes } = parseGuesses({
      guesses: [
        { line: 1, category: 1, fund: 1, confidence: 99, reason: "Read as a garden supplier." },
        { line: 2, category: 1, fund: 1, confidence: 80, reason: "An expense category for money in." },
        { line: 3, category: 0, fund: 1, confidence: 0, reason: "" },
        { line: 9, category: 1, fund: 1, confidence: 80, reason: "No such line." }
      ],
      notes: [{ note: 1, text: "Office Depot was paid $64.50 twice, on May 2 and May 5. That is $129.00 in all." }]
    }, input);
    assert.deepEqual(guesses, [{ accountId: "A-BUILDING", fundId: "F-GENERAL", confidence: 85, reason: "Read as a garden supplier." }, null, null]);
    assert.deepEqual(notes, [null], "a sum we did not give is not shown");
    const again = parseGuesses({
      guesses: [{ line: 1, category: 3, fund: 7, confidence: 50, reason: "x" }, { line: 2, category: 2, fund: 2, confidence: 40, reason: "About $1.20 of interest." }, { line: 1, category: 1, fund: 1, confidence: 50, reason: "" }],
      notes: [{ note: 1, text: "Office Depot was paid $64.50 on May 2 and again on May 5. Worth a quick look." }, { note: 2, text: "No such note." }]
    }, input);
    assert.deepEqual(again.guesses, [{ accountId: "A-BUILDING", fundId: "F-GENERAL", confidence: 50, reason: "" }, { accountId: "A-OTHERINC", fundId: "F-MISSIONS", confidence: 40, reason: "" }, null]);
    assert.equal(again.notes[0], "Office Depot was paid $64.50 on May 2 and again on May 5. Worth a quick look.");
    for (const junk of [null, "text", [], { guesses: "no" }, { guesses: [null, 4, {}] }]) assert.deepEqual(parseGuesses(junk, input).guesses, [null, null, null]);
  });

  it("wording is kept only when every number in it is one of ours", () => {
    const ok = new Set(["3000.00", "3000", "2028", "6"]);
    assert.deepEqual(parseWording({ paragraphs: ["In all, $3,000.00 came in."] }, ok), ["In all, $3,000.00 came in."]);
    assert.equal(parseWording({ paragraphs: ["In all, $3,000.00 came in.", "That is 12% up."] }, ok), null);
    assert.equal(parseWording({ paragraphs: [] }, ok), null);
    assert.equal(parseWording("nope", ok), null);
  });

  it("the pretend model answers in the model's own shape and follows the examples", () => {
    const first = parseGuesses(pretendGuess({ ...input, examples: [] }), input);
    assert.deepEqual(first.guesses.map((g) => g?.accountId ?? null), ["A-BUILDING", "A-OTHERINC", null]);
    const learned = parseGuesses(pretendGuess({ ...input, examples: [{ payee: "GREENLEAF GARDEN CTR", moneyIn: false, account: "Bank fees", fund: "Missions" }] }), input);
    assert.deepEqual([learned.guesses[0]?.accountId, learned.guesses[0]?.fundId], ["A-FEES", "F-MISSIONS"]);
  });

  it("the daily limit comes from SMART_DAILY_LIMIT", () => {
    assert.deepEqual([dailyLimit({}), dailyLimit({ SMART_DAILY_LIMIT: "3" }), dailyLimit({ SMART_DAILY_LIMIT: "0" }), dailyLimit({ SMART_DAILY_LIMIT: "lots" }), dailyLimit({ SMART_DAILY_LIMIT: " " })], [12, 3, 0, 12, 12]);
  });
});

type Role = "view" | "edit" | "close";
const PERMS: Record<Role, string[]> = { view: ["Accounting__View"], edit: ["Accounting__View", "Accounting__Edit"], close: ["Accounting__View", "Accounting__Edit", "Accounting__Close"] };
const token = (churchId: string, role: Role) => `${churchId}|USR00000007|${role}`;
function fakeUser(header: string | undefined): AuthenticatedUser {
  const [churchId = "", userId = "", role = "view"] = (header ?? "").replace(/^Bearer /, "").split("|");
  const permissions = PERMS[role as Role] ?? [];
  return {
    id: userId,
    churchId,
    firstName: "Pat",
    lastName: "Treasurer",
    email: "pat@example.org",
    permissions,
    checkAccess: (p: { contentType: string; action: string }) => permissions.includes(`${p.contentType}__${p.action}`)
  } as unknown as AuthenticatedUser;
}

let dbs: TestDbs;
let server: Server;
let base = "";
const GRACE = "CHUGRACE001";
const OTHER = "CHUOTHER002";
const NOPLAN = "CHUNOPLAN03";
const PAT = "Pat Treasurer (USR00000007)";
const saved: Record<string, string | undefined> = {};

async function call(method: "GET" | "POST", path: string, auth: string, body?: unknown) {
  const res = await fetch(base + path, { method, headers: { authorization: `Bearer ${auth}`, ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: (await res.json()) as any };
}
const ok = async (method: "GET" | "POST", path: string, auth: string, body?: unknown) => {
  const r = await call(method, path, auth, body);
  assert.equal(r.status, 200, `${method} ${path} → ${r.status} ${JSON.stringify(r.body)}`);
  return r.body;
};

// The pretend Anthropic client: it records what it was sent and answers from a script.
const sent: Record<string, any>[] = [];
let answer: (prompt: string) => unknown = () => ({ guesses: [], notes: [] });
let stopReason = "end_turn";
let broken = false;

describe("the bookkeeper over HTTP", { skip: !reachable }, () => {
  const acct: Record<string, Record<string, string>> = {};
  const general: Record<string, string> = {};
  const bank: Record<string, string> = {};
  const edit = token(GRACE, "edit");
  const today = new Date().toISOString().slice(0, 10);
  const mdy = (iso: string) => `${iso.slice(5, 7)}/${iso.slice(8, 10)}/${iso.slice(0, 4)}`;
  const bring = (church: string, name: string, ...lines: string[]) => ok("POST", `/bank/accounts/${bank[church]}/import`, token(church, "edit"), { fileName: name, text: ["Date,Description,Amount", ...lines].join("\n"), mapping: { date: "Date", description: "Description", amount: "Amount", dateOrder: "MDY" } });
  const items = async (auth = edit) => (await ok("GET", "/smart/bookkeeper", auth)).items as any[];
  const find = async (text: string) => (await items()).find((i) => i.title.includes(text));
  // The category list as the model is given it: live income and expense categories that aren't system accounts, in chart order.
  let building = 0;

  before(async () => {
    for (const k of ["SMART_CHURCH_IDS", "ANTHROPIC_API_KEY", "SMART_PRETEND_READER", "SMART_DAILY_LIMIT", "SMART_MODEL"]) saved[k] = process.env[k];
    process.env.SMART_CHURCH_IDS = `${GRACE},${OTHER}`;
    process.env.ANTHROPIC_API_KEY = "test-key-never-sent";
    delete process.env.SMART_PRETEND_READER;
    delete process.env.SMART_DAILY_LIMIT;
    delete process.env.SMART_MODEL;
    dbs = await createTestDbs();
    setAccountingPoolsForTests({ accounting: dbs.accounting, giving: dbs.b1, membership: dbs.b1 });
    setModelClientForTests(async (params) => {
      sent.push(params);
      if (broken) throw Object.assign(new Error("boom with a payee name in it"), { name: "APIConnectionError" });
      const prompt = String((params.messages as { content: string }[])[0].content);
      return { stop_reason: stopReason, content: [{ type: "text", text: JSON.stringify(answer(prompt)) }], usage: { input_tokens: 2100, output_tokens: 640 } };
    });
    for (const church of [GRACE, OTHER, NOPLAN]) {
      const made = await setupChurch(dbs.accounting, { churchId: church, timeZone: "America/Chicago" });
      general[church] = made.generalFundId;
      const rows = await dbs.accounting.selectFrom("acctAccounts").select(["id", "code", "type", "systemRole"]).where("churchId", "=", church).orderBy("sort").execute();
      acct[church] = Object.fromEntries(rows.map((a) => [a.code, a.id]));
      if (church === GRACE) building = rows.filter((a) => !a.systemRole && (a.type === "income" || a.type === "expense")).findIndex((a) => a.code === "5300") + 1;
      bank[church] = await createBankAccount(dbs.accounting, { churchId: church, accountId: acct[church]["1000"], name: "Checking" });
    }
    const app = express();
    app.use(express.json({ limit: "50mb" }));
    app.use("/accounting", createAccountingRouter({ authenticate: async (req) => fakeUser(req.headers.authorization) }));
    server = app.listen(0);
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/accounting`;
  });
  after(async () => {
    setModelClientForTests(null);
    await new Promise((r) => server.close(r));
    setAccountingPoolsForTests({});
    await dbs.close();
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  });

  it("off for a church that isn't named: 503 on every route, and the menu badge just says off", async () => {
    const t = token(NOPLAN, "close");
    for (const [m, p] of [
      ["GET", "/smart/bookkeeper"],
      ["POST", "/smart/bookkeeper/prepare"],
      ["POST", "/smart/bookkeeper/approve"],
      ["POST", "/smart/bookkeeper/dismiss"],
      ["POST", "/smart/bookkeeper/month-end"],
      ["POST", "/smart/bookkeeper/board-report"],
      ["POST", "/smart/photo-outcome"],
      ["GET", "/smart/bookkeeper/usage"]
    ] as const) {
      const r = await call(m, p, t, m === "POST" ? { items: [{ id: "x" }] } : undefined);
      assert.deepEqual([r.status, r.body.error?.code], [503, "SMART_OFF"], p);
    }
    assert.deepEqual(await ok("GET", "/smart/bookkeeper/count", t), { on: false, waiting: 0 });
    assert.deepEqual(await ok("GET", "/smart", t), { photoEntry: false, bookkeeper: false });
    assert.equal(sent.length, 0);
  });

  it("the list is built from the books; a first guess is asked for once, in one request", async () => {
    assert.ok(building > 0);
    // A check written 30 days before it clears is outside the automatic matcher's window.
    await recordMoneyOut(dbs.accounting, {
      churchId: GRACE,
      paidOn: addDays(today, -40),
      paidFromAccountId: acct[GRACE]["1000"],
      method: "check",
      checkNumber: "2001",
      createdBy: "x",
      lines: [{ accountId: acct[GRACE]["5100"], fundId: general[GRACE], amountCents: 12500 }]
    });
    await bring(GRACE, "one.csv", `${mdy(addDays(today, -35))},POS 0105 CITY POWER #88213,-40.00`);
    const power = (await ok("GET", `/bank/accounts/${bank[GRACE]}/lines`, edit)).lines[0].id;
    await ok("POST", `/bank/lines/${power}/post`, edit, { accountId: acct[GRACE]["5300"], fundId: general[GRACE] });
    await bring(
      GRACE, "two.csv", `${mdy(addDays(today, -8))},POS 0204 CITY POWER #90411,-41.50`, `${mdy(addDays(today, -7))},GREENLEAF GARDEN CTR,-88.00`, `${mdy(addDays(today, -6))},MYSTERY 4471,-5.00`, `${mdy(addDays(today, -10))},CHECK PAID,-125.00`
    );

    const viewer = token(GRACE, "view");
    let list = await ok("GET", "/smart/bookkeeper", viewer);
    assert.deepEqual(list.items.map((i: any) => [i.kind, i.source, i.title]).sort(), [["match", "rule", "CHECK PAID"], ["sort", "last_time", "POS 0204 CITY POWER #90411"]]);
    assert.deepEqual([list.waiting, list.unprepared, list.toGuess], [2, 2, 2]);
    const last = list.items.find((i: any) => i.source === "last_time");
    assert.match(last.reason, /^You put Pos City Power in Building and utilities, General once\. That was entry #\d+\.$/);
    assert.deepEqual([last.accountId, last.fundId, last.entries.length], [acct[GRACE]["5300"], general[GRACE], 1]);
    const match = list.items.find((i: any) => i.kind === "match");
    assert.match(match.reason, /^Same amount as entry #\d+, dated .+ \(30 days earlier\)\. A match adds nothing new to the books\.$/);
    assert.deepEqual(await ok("GET", "/smart/bookkeeper/count", viewer), { on: true, waiting: 2 });

    // Someone who may only look can't set anything going.
    for (const p of ["prepare", "approve", "dismiss"]) assert.equal((await call("POST", `/smart/bookkeeper/${p}`, viewer, { items: [{ id: last.id }], id: last.id })).status, 403, p);
    for (const p of ["month-end", "board-report"]) assert.equal((await call("POST", `/smart/bookkeeper/${p}`, edit, {})).status, 403, `${p} needs Close`);
    assert.equal(sent.length, 0, "reading the list never asks the model");

    answer = () => ({ guesses: [{ line: 1, category: building, fund: 1, confidence: 62, reason: "Read as a garden supplier." }, { line: 2, category: 0, fund: 1, confidence: 0, reason: "" }], notes: [] });
    assert.deepEqual(await ok("POST", "/smart/bookkeeper/prepare", edit), { asked: true, limited: false, failed: false, guesses: 1, asking: 2 });
    assert.equal(sent.length, 1);
    const req = sent[0];
    assert.deepEqual([req.model, req.thinking, req.output_config.effort, req.output_config.format.type, req.fallbacks], ["claude-opus-5-5", { type: "adaptive" }, "low", "json_schema", "default"]);
    assert.equal(req.output_config.format.schema, GUESS_SCHEMA);
    assert.equal(req.messages.length, 1);
    const prompt = req.messages[0].content as string;
    assert.match(prompt, /1\. money out, \$88\.00, "GREENLEAF GARDEN CTR"\n2\. money out, \$5\.00, "MYSTERY 4471"/);
    assert.doesNotMatch(prompt, /CITY POWER|CHECK PAID/, "payees already sorted or matched are not sent");
    assert.doesNotMatch(prompt, /chose before/, "no corrections yet");
    assert.doesNotMatch(prompt, /Processing fees|Tithes and offerings/, "system accounts are not offered");
    assert.match(prompt, new RegExp(`\\n${building}\\. Building and utilities \\(expense\\)`));

    list = await ok("GET", "/smart/bookkeeper", edit);
    const guess = list.items.find((i: any) => i.source === "ai");
    assert.deepEqual([guess.title, guess.accountId, guess.fundId, guess.confidence, guess.reason], ["GREENLEAF GARDEN CTR", acct[GRACE]["5300"], general[GRACE], 62, "Read as a garden supplier."]);
    assert.deepEqual([list.waiting, list.unprepared, list.toGuess], [3, 1, 0], "the line with no suggestion stays off the list and is not asked about again");
    assert.deepEqual(await ok("POST", "/smart/bookkeeper/prepare", edit), { asked: false, limited: false, failed: false, guesses: 0, asking: 0 });
    assert.equal(sent.length, 1, "nothing new, so no second request");
    const used = await ok("GET", "/smart/bookkeeper/usage", edit);
    assert.deepEqual([used.requests, used.inputTokens, used.outputTokens, used.dailyLimit], [1, 2100, 640, 12]);
    assert.equal((await call("GET", "/smart/bookkeeper/last-request", edit)).status, 404, "only where the pretend model runs");
  });

  it("approving posts as the user who clicked; a change is logged as a change", async () => {
    const [power, garden, check] = [await find("CITY POWER"), await find("GREENLEAF"), await find("CHECK PAID")];
    const r = await ok("POST", "/smart/bookkeeper/approve", edit, { items: [{ id: power.id }, { id: garden.id, accountId: acct[GRACE]["5100"] }, { id: check.id }, { id: "sort:nosuchline1" }] });
    assert.deepEqual(r.results.map((x: any) => x.ok), [true, true, true, false]);
    assert.match(r.results[3].message, /no longer waiting/);
    assert.equal(r.approved, 3);
    const entries = await dbs.accounting.selectFrom("acctJournalEntries").select(["sourceId", "postedBy", "entryNumber"]).where("churchId", "=", GRACE).where("sourceType", "=", "bank_line").orderBy("entryNumber").execute();
    assert.deepEqual(entries.slice(1).map((e) => [e.sourceId, e.postedBy]), [[power.bankTxnId, PAT], [garden.bankTxnId, PAT]]);
    assert.equal(r.results[0].entryNumber, Number(entries[1].entryNumber));
    const gardenLine = await dbs.accounting.selectFrom("acctJournalLines as l").innerJoin("acctJournalEntries as e", "e.id", "l.entryId").select(["l.accountId", "l.amountCents"])
      .where("e.sourceId", "=", garden.bankTxnId).where("l.accountId", "!=", acct[GRACE]["1000"]).executeTakeFirstOrThrow();
    assert.deepEqual([gardenLine.accountId, Number(gardenLine.amountCents)], [acct[GRACE]["5100"], 8800], "the treasurer's choice is what was recorded");
    const matched = await dbs.accounting.selectFrom("acctBankMatches").select(["entryId", "matchedBy"]).where("bankTxnId", "=", check.bankTxnId).executeTakeFirstOrThrow();
    assert.deepEqual([matched.entryId, matched.matchedBy], [check.match.entryId, PAT]);
    assert.deepEqual(await items(), []);

    const log = await dbs.accounting.selectFrom("acctSmartSuggestions as s").innerJoin("acctSmartOutcomes as o", "o.suggestionId", "s.id")
      .select([
        "s.kind", "s.source", "s.model", "s.promptVersion", "o.outcome", "o.changedTo", "o.decidedBy", "o.entryId"
      ]).where("s.churchId", "=", GRACE).execute();
    assert.deepEqual(log.map((x) => `${x.kind} ${x.source} ${x.outcome}`).sort(), ["match rule accepted", "sort ai changed", "sort last_time accepted"]);
    const changed = log.find((x) => x.outcome === "changed")!;
    assert.deepEqual([changed.model, changed.promptVersion, (changed.changedTo as { accountId: string }).accountId, changed.decidedBy], ["claude-opus-5-5", "bk-1", acct[GRACE]["5100"], PAT]);
    assert.ok(log.every((x) => x.entryId), "each outcome names the entry it led to");
  });

  it("the church's own corrections go with its next request, and never with another church's", async () => {
    await bring(GRACE, "three.csv", `${mdy(addDays(today, -3))},GREENLEAF GARDEN CTR,-45.00`, `${mdy(addDays(today, -2))},ACME LAWN SERVICE,-60.00`);
    const again = await find("GREENLEAF");
    assert.deepEqual([again.source, again.accountId], ["last_time", acct[GRACE]["5100"]], "sorted once, it is now the same as last time, with the corrected category");
    answer = () => ({ guesses: [{ line: 1, category: building, fund: 1, confidence: 55, reason: "Read as a lawn care company, about $60 a visit." }], notes: [] });
    await ok("POST", "/smart/bookkeeper/prepare", edit);
    assert.equal(sent.length, 2);
    const prompt = sent[1].messages[0].content as string;
    assert.match(prompt, /What this church's treasurer chose before/);
    assert.match(prompt, /- "GREENLEAF GARDEN CTR", money out: Ministry, General \(the first guess was Building and utilities; the treasurer corrected it\)/);
    assert.match(prompt, /- "POS CITY POWER", money out: Building and utilities, General\n/);
    const lawn = await find("ACME LAWN");
    assert.deepEqual([lawn.source, lawn.reason], ["ai", ""], "a reason with a number in it is not shown");
    await ok("POST", "/smart/bookkeeper/dismiss", edit, { id: lawn.id });
    assert.equal(await find("ACME LAWN"), undefined);
    assert.equal((await call("POST", "/smart/bookkeeper/dismiss", edit, { id: lawn.id })).status, 404);
    assert.equal((await ok("GET", `/bank/accounts/${bank[GRACE]}/lines`, edit)).lines.some((l: any) => l.description === "ACME LAWN SERVICE"), true, "a dismissed line still waits on the Bank page");

    const page = await ok("GET", "/smart/bookkeeper", edit);
    const row = (key: string) => { const x = page.scores.days30.find((s: any) => s.key === key); return [x.label, x.decided, x.accepted, x.changed, x.dismissed]; };
    assert.deepEqual(row("sort_last_time"), ["Bank lines sorted", 1, 1, 0, 0]);
    assert.deepEqual(row("sort_ai"), ["First guesses", 2, 0, 1, 1]);
    assert.deepEqual(row("match"), ["Matches", 1, 1, 0, 0]);
    assert.equal(page.learning.examplesLastSent, 2);

    // Another church with the very same payee: nothing of Grace's goes along.
    await bring(OTHER, "o.csv", `${mdy(addDays(today, -3))},GREENLEAF GARDEN CTR,-45.00`);
    assert.deepEqual(await items(token(OTHER, "edit")), []);
    answer = () => ({ guesses: [], notes: [] });
    await ok("POST", "/smart/bookkeeper/prepare", token(OTHER, "edit"));
    assert.equal(sent.length, 3);
    assert.match(sent[2].messages[0].content, /GREENLEAF GARDEN CTR/);
    assert.doesNotMatch(sent[2].messages[0].content, /chose before|Ministry, General/);
  });

  it("a first guess sorted on the Bank page instead is logged the next time the list is prepared", async () => {
    await bring(GRACE, "four.csv", `${mdy(addDays(today, -1))},RIVERSIDE HARDWARE,-19.00`);
    answer = () => ({ guesses: [{ line: 1, category: building, fund: 1, confidence: 70, reason: "Read as a hardware shop." }], notes: [] });
    await ok("POST", "/smart/bookkeeper/prepare", edit);
    const line = await find("RIVERSIDE");
    await ok("POST", `/bank/lines/${line.bankTxnId}/post`, edit, { accountId: acct[GRACE]["5900"], fundId: line.fundId });
    await ok("POST", "/smart/bookkeeper/prepare", edit);
    const row = await dbs.accounting.selectFrom("acctSmartSuggestions as s").innerJoin("acctSmartOutcomes as o", "o.suggestionId", "s.id").select(["o.outcome", "o.decidedBy", "o.changedTo"])
      .where("s.subjectKey", "=", `sort:${line.bankTxnId}`).executeTakeFirstOrThrow();
    assert.deepEqual([row.outcome, row.decidedBy, (row.changedTo as { accountId: string }).accountId], ["changed", "system: sorted on the Bank page", acct[GRACE]["5900"]]);
  });

  it("something worth a look works with our own sentence, and takes kinder wording only when its numbers are ours", async () => {
    const depot = await createPayee(dbs.accounting, GRACE, { name: "Office Depot" });
    const pay = (date: string) => recordMoneyOut(dbs.accounting, { churchId: GRACE, paidOn: date, payeeId: depot, paidFromAccountId: acct[GRACE]["1000"], method: "ach", createdBy: "x", lines: [{ accountId: acct[GRACE]["5100"], fundId: general[GRACE], amountCents: 6450 }] });
    await pay(addDays(today, -4));
    const second = await pay(addDays(today, -2));
    const before = await find("paid twice");
    assert.match(before.reason, /^Office Depot was paid \$64\.50 on .+ and again on .+\. If one of them is a mistake, void it\. If both are right, mark this fine\.$/);
    assert.deepEqual([before.kind, before.worded, before.entries.length], ["flag", false, 2]);
    answer = (prompt) => {
      const sentence = /1\. This may have been paid twice: (.+)/.exec(prompt)![1];
      return { guesses: [], notes: [{ note: 1, text: `It looks like Office Depot may have been paid twice. ${sentence.split(". ")[0]}.` }] };
    };
    const n = sent.length;
    await ok("POST", "/smart/bookkeeper/prepare", edit);
    assert.equal(sent.length, n + 1);
    assert.match(sent[n].messages[0].content, /PART 1\. These were found in the books by fixed rules/);
    const worded = await find("paid twice");
    assert.match(worded.reason, /^It looks like Office Depot may have been paid twice\. Office Depot was paid \$64\.50 on/);
    assert.equal(worded.worded, true);
    assert.equal((await ok("POST", "/smart/bookkeeper/approve", edit, { items: [{ id: worded.id }] })).results[0].ok, false, "a flag has nothing to approve");

    // Fixing the cause (voiding the second payment) clears it, and that is logged as dealt with.
    await ok("POST", `/money-out/${second.moneyOut.id}/void`, token(GRACE, "close"), { reason: "Paid twice" });
    assert.equal(await find("paid twice"), undefined);
    await ok("POST", "/smart/bookkeeper/prepare", edit);
    const row = await dbs.accounting.selectFrom("acctSmartSuggestions as s").innerJoin("acctSmartOutcomes as o", "o.suggestionId", "s.id").select(["o.outcome", "o.decidedBy"])
      .where("s.churchId", "=", GRACE).where("s.kind", "=", "flag").executeTakeFirstOrThrow();
    assert.deepEqual([row.outcome, row.decidedBy], ["accepted", "system: no longer found"]);
  });

  it("a refusal, a broken answer or a failed request only means no suggestion; the daily limit stops asking", async () => {
    const tries = async (name: string, payee: string) => { await bring(GRACE, name, `${mdy(addDays(today, -1))},${payee},-30.00`); return ok("POST", "/smart/bookkeeper/prepare", edit); };
    stopReason = "refusal";
    assert.deepEqual([(await tries("r.csv", "REFUSED PAYEE CO")).failed, await find("REFUSED PAYEE")], [true, undefined]);
    stopReason = "end_turn";
    answer = () => "not what we asked for";
    assert.deepEqual([(await tries("j.csv", "JUNK ANSWER CO")).guesses, await find("JUNK ANSWER")], [0, undefined]);
    broken = true;
    const errors: unknown[][] = [];
    const real = console.error;
    console.error = (...a: unknown[]) => { errors.push(a); };
    try { assert.equal((await tries("b.csv", "BROKEN LINK CO")).failed, true); } finally { console.error = real; broken = false; }
    assert.equal(JSON.stringify(errors).includes("payee name"), false, "the error's text is not logged, only its kind");
    assert.match(JSON.stringify(errors), /APIConnectionError/);
    const requests = await dbs.accounting.selectFrom("acctSmartRequests").select(["ok"]).where("churchId", "=", GRACE).execute();
    assert.ok(requests.some((r) => !Number(r.ok)));
    process.env.SMART_DAILY_LIMIT = String(requests.length);
    const n = sent.length;
    const limited = await tries("l.csv", "ONE TOO MANY CO");
    delete process.env.SMART_DAILY_LIMIT;
    assert.deepEqual([limited.asked, limited.limited, sent.length], [false, true, n]);
  });

  it("the month in plain words: figures from the books; a board report only from a closed month", async () => {
    const boss = token(GRACE, "close");
    const month = addDays(today, -35).slice(0, 7);
    answer = (prompt) => ({ paragraphs: [/The program's text:\n(.+)/.exec(prompt)![1].replace("In ", "All told, in ")] });
    const m = await ok("POST", "/smart/bookkeeper/month-end", boss, { month });
    assert.equal(m.ym, month);
    assert.ok(m.figures.some((f: any) => f.key === "expenses" && /Statement of activities/.test(f.source)));
    assert.equal(m.inShort.by, "smart");
    assert.match(m.inShort.paragraphs[0], /^All told, in /);
    assert.ok(m.checks.length > 0 && m.closed === false);
    const n = sent.length;
    assert.equal((await ok("POST", "/smart/bookkeeper/month-end", boss, { month })).inShort.by, "smart");
    assert.equal(sent.length, n, "the same month and figures are not asked about twice");
    assert.deepEqual([sent[n - 1].output_config.effort, sent[n - 1].model], ["medium", "claude-opus-5-5"]);

    const open = await call("POST", "/smart/bookkeeper/board-report", boss, { month });
    assert.deepEqual([open.status, open.body.error.code], [400, "NOT_CLOSED"]);
    const end = new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0)).toISOString().slice(0, 10);
    await ok("POST", "/close", boss, { throughDate: end, acceptWarnings: true });
    answer = () => ({ paragraphs: ["Treasurer's report", "Giving was up 14% on last year."] });
    const draft = await ok("POST", "/smart/bookkeeper/board-report", boss, { month });
    assert.equal(draft.by, "figures", "wording with a number that is not in the books is thrown away");
    assert.deepEqual(draft.draft, draft.ours);
    assert.match(draft.draft[0], /^Treasurer's report for /);
    assert.ok(draft.allowedNumbers.length > 30 && draft.figures.length >= 4);
    await ok("POST", "/smart/bookkeeper/board-report/used", boss, { suggestionId: draft.suggestionId, changed: true });
    await ok("POST", "/smart/bookkeeper/board-report/used", boss, { suggestionId: draft.suggestionId, changed: false });
    const used = await dbs.accounting.selectFrom("acctSmartOutcomes").select("outcome").where("suggestionId", "=", draft.suggestionId).execute();
    assert.deepEqual(used.map((u) => u.outcome), ["changed"], "printed once, logged once");
  });

  it("the replay scores logged decisions against today's prompt, holding each payee's own answer back", async () => {
    const r = await replay(dbs.accounting, { churchId: GRACE, today, pretend: true, model: "unused" });
    // Three payees were decided: City Power (kept), Greenleaf (changed to Ministry) and Riverside (changed on the Bank page).
    assert.deepEqual([r.cases, r.requests, r.model, r.atTheTime], [3, 1, "pretend", { firstGuesses: 2, acceptedAsIs: 0 }]);
    assert.deepEqual([r.right, r.categoryOnly, r.wrong, r.noSuggestion], [1, 0, 2, 0], "the pretend model has no way to know Greenleaf is Ministry once its own answer is held back");
    const report = replayReport(r);
    assert.match(report, /same category and fund as the treasurer chose: 1 of 3 \(33%\)/);
    assert.doesNotMatch(report, /GREENLEAF|POWER|\$/, "counts only");
    const none = await replay(dbs.accounting, { churchId: NOPLAN, today, pretend: true, model: "unused" });
    assert.deepEqual([none.cases, none.requests], [0, 0]);
  });

  it("a photo's corrections land in the same log, as counts only", async () => {
    await ok("POST", "/smart/photo-outcome", edit, { kind: "deposit", valuesRead: 18, valuesUnsure: 1, valuesChanged: 2, entryId: "ENT00000001", name: "M. Lopez", amount: "500.00" });
    await ok("POST", "/smart/photo-outcome", edit, { kind: "bill", valuesRead: 6, valuesUnsure: 0, valuesChanged: 0 });
    assert.equal((await call("POST", "/smart/photo-outcome", edit, { kind: "selfie" })).status, 400);
    const rows = await dbs.accounting.selectFrom("acctSmartSuggestions as s").innerJoin("acctSmartOutcomes as o", "o.suggestionId", "s.id").select(["s.kind", "s.suggestion", "o.outcome", "o.changedTo"])
      .where("s.churchId", "=", GRACE).where("s.kind", "in", ["photo_deposit", "photo_bill"]).execute();
    assert.deepEqual(rows.map((r) => `${r.kind} ${r.outcome}`).sort(), ["photo_bill accepted", "photo_deposit changed"]);
    assert.equal(JSON.stringify(rows).includes("Lopez"), false);
    const card = (await ok("GET", "/smart/bookkeeper", edit)).scores.days30.find((s: any) => s.key === "photo");
    assert.deepEqual([card.decided, card.accepted, card.rate], [2, 1, 0.5]);
  });
});
