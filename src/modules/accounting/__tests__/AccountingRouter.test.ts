import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import express from "express";
import type { AuthenticatedUser } from "@churchapps/apihelper";
import { setAccountingPoolsForTests } from "../AccountingDb.js";
import { allowed, createAccountingRouter, errorReply, ROUTES, safeError, whoIs } from "../AccountingRouter.js";
import { entrySize, monthEnd, spreadYear } from "../AccountingService.js";
import { LedgerError } from "../core/errors.js";
import { nightlyDue } from "../AccountingJobs.js";
import { setupChurch } from "../core/setup/setupChurch.js";
import { addGift, createTestDbs, id, mysqlReachable, type TestDbs } from "./testDb.js";

// Dates are in October and November 2026: a month can only be closed once it is over.
// The whole path a treasurer takes, through HTTP: log in, switch accounting on, see Sunday's
// offering waiting, deposit it, match the bank line, close the month. Plus the three rules the
// router exists for: logged in, own church only, right permission.

const reachable = await mysqlReachable();
if (!reachable) console.warn("⚠️  accounting router tests skipped: no MySQL at 127.0.0.1:3306 (set ACCT_TEST_HOST / ACCT_TEST_PORT)");

type Role = "none" | "view" | "edit" | "close";
const PERMS: Record<Role, string[]> = {
  none: ["Donations__View"],
  view: ["Accounting__View"],
  edit: ["Accounting__View", "Accounting__Edit"],
  close: ["Accounting__View", "Accounting__Edit", "Accounting__Close"]
};

/** A login token for the test server: "church|user|role". The real server checks a signed JWT instead. */
const token = (churchId: string, role: Role, user = "USR00000001") => `${churchId}|${user}|${role}`;

function fakeUser(header: string | undefined): AuthenticatedUser {
  const [churchId = "", userId = "", role = "none"] = (header ?? "").replace(/^Bearer /, "").split("|");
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

async function call(method: "GET" | "POST", path: string, auth: string | null, body?: unknown) {
  const res = await fetch(base + path, {
    method,
    headers: { ...(auth ? { authorization: `Bearer ${auth}` } : {}), ...(body ? { "content-type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined
  });
  return { status: res.status, body: (await res.json()) as any }; // eslint-disable-line @typescript-eslint/no-explicit-any
}
const ok = async (method: "GET" | "POST", path: string, auth: string, body?: unknown) => {
  const r = await call(method, path, auth, body);
  assert.equal(r.status, 200, `${method} ${path} → ${r.status} ${JSON.stringify(r.body)}`);
  return r.body;
};

describe("accounting over HTTP", { skip: !reachable }, () => {
  before(async () => {
    dbs = await createTestDbs();
    setAccountingPoolsForTests({ accounting: dbs.accounting, giving: dbs.b1, membership: dbs.b1 });
    const app = express();
    app.use(express.json({ limit: "50mb" }));
    app.use("/accounting", createAccountingRouter({ authenticate: async (req) => fakeUser(req.headers.authorization) }));
    server = app.listen(0);
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/accounting`;
  });
  after(async () => {
    await new Promise((r) => server.close(r));
    setAccountingPoolsForTests({});
    await dbs.close();
  });

  const grace = id("CHA");
  const other = id("CHB");
  const b1General = id("GFG");
  const b1Missions = id("GFM");
  const treasurer = token(grace, "close");

  it("refuses anyone not logged in, and anyone whose role lacks the permission", async () => {
    assert.equal((await call("GET", "/status", null)).status, 401);
    assert.equal((await call("GET", "/status", token(grace, "none"))).status, 403);
    assert.equal((await call("GET", "/status", token(grace, "view"))).status, 200);
    assert.equal((await call("POST", "/deposits", token(grace, "view"), {})).status, 403);
    assert.equal((await call("POST", "/close", token(grace, "edit"), {})).status, 403);
    assert.equal((await call("POST", "/setup", token(grace, "edit"), {})).status, 403);
    assert.equal((await call("POST", "/deposits/ABCDEFGHIJK/void", token(grace, "edit"), {})).status, 403);
  });

  it("every route names a permission, and nothing changes the books on a GET", () => {
    for (const [method, path, need] of ROUTES) {
      assert.ok(["view", "edit", "close"].includes(need), path);
      if (method === "get") assert.equal(need, "view", `${path}: reading needs only view`);
      else assert.notEqual(need, "view", `${path}: a POST must need edit or close`);
    }
  });

  it("before setup: says so, and lists B1's giving funds to choose from", async () => {
    await dbs.b1.insertInto("funds").values([
      { id: b1General, churchId: grace, name: "General Fund" },
      { id: b1Missions, churchId: grace, name: "Missions" },
      { id: id("GFX"), churchId: other, name: "Someone else's fund" }
    ]).execute();
    assert.deepEqual(await ok("GET", "/status", treasurer), { enabled: false });
    const funds = await ok("GET", "/setup/giving-funds", treasurer);
    assert.deepEqual(funds.map((f: { name: string }) => f.name).sort(), ["General Fund", "Missions"]);
    const home = await call("GET", "/home", treasurer);
    assert.equal(home.status, 409);
    assert.equal(home.body.error.code, "CHURCH_NOT_SET_UP");
  });

  it("setup takes the church from the login, never from the request", async () => {
    const otherFund = (await dbs.b1.selectFrom("funds").select("id").where("churchId", "=", other).executeTakeFirstOrThrow()).id as string;
    assert.equal((await call("POST", "/setup", treasurer, { checking: { last4: "12" } })).status, 400);
    const bad = await call("POST", "/setup", treasurer, { funds: [{ givingFundId: otherFund, kind: "restricted" }] });
    assert.equal(bad.status, 404, "another church's giving fund is refused");
    const res = await ok("POST", "/setup", treasurer, {
      churchId: other,
      timeZone: "America/Chicago",
      checking: { name: "First Bank checking", last4: "4821" },
      funds: [{ givingFundId: b1General, kind: "general" }, { givingFundId: b1Missions, kind: "restricted" }]
    });
    assert.equal(res.enabled, true);
    assert.equal(res.settings.churchId, grace);
    assert.equal((await ok("GET", "/status", token(other, "close"))).enabled, false, "the other church was not set up");
    const again = await call("POST", "/setup", treasurer, {});
    assert.equal(again.status, 400);
    assert.equal(again.body.error.code, "ALREADY_SET_UP");
    const chart = await ok("GET", "/chart", treasurer);
    const general = chart.funds.find((f: { name: string }) => f.name === "General");
    assert.equal(general.givingFundId, b1General);
    assert.equal(chart.funds.find((f: { name: string }) => f.name === "Missions").restriction, "with_donor");
  });

  let checking = "";
  let bankAccountId = "";
  let depositEntry = 0;

  it("Sunday's offering: entered in B1, shows as waiting, and is deposited", async () => {
    const batch = id("BAT");
    await dbs.b1.insertInto("donationBatches").values({ id: batch, churchId: grace, name: "Sunday October 4", batchDate: "2026-10-04 00:00:00" }).execute();
    const person = id("PER");
    await dbs.b1.insertInto("people").values({ id: person, churchId: grace, displayName: "Dana Giver" }).execute();
    const g1 = await addGift(dbs.b1, { churchId: grace, batchId: batch, personId: person, date: "2026-10-04", method: "Check", details: "1042", splits: [{ fundId: b1General, amount: 200 }, { fundId: b1Missions, amount: 50 }] });
    const g2 = await addGift(dbs.b1, { churchId: grace, batchId: batch, date: "2026-10-04", splits: [{ fundId: b1General, amount: 75.5 }] });
    await addGift(dbs.b1, { churchId: other, date: "2026-10-04", splits: [{ fundId: b1General, amount: 999 }] });

    assert.equal((await call("POST", "/gifts/refresh", token(grace, "view"))).status, 403);
    // Nothing reaches the books until the church has chosen its start day.
    const early = await call("POST", "/gifts/refresh", treasurer);
    assert.equal(early.body.error.code, "START_DAY_NEEDED");
    assert.equal((await ok("GET", "/status", treasurer)).openingDone, false);
    await addGift(dbs.b1, { churchId: grace, date: "2026-09-27", splits: [{ fundId: b1General, amount: 40 }] }); // before the start day: stays out
    const started = await ok("POST", "/start", treasurer, { startDate: "2026-10-01" });
    assert.equal(started.openingDone, true);
    assert.equal(started.settings.cutoverDate, "2026-09-30");
    assert.equal(started.gifts.failed, 0);
    assert.equal((await call("POST", "/start", treasurer, { startDate: "2026-11-01" })).body.error.code, "ALREADY_OPENED");
    await ok("POST", "/gifts/refresh", treasurer);

    const waiting = await ok("GET", "/deposits/waiting", treasurer);
    assert.equal(waiting.batches.length, 1);
    assert.equal(waiting.batches[0].name, "Sunday October 4");
    assert.equal(waiting.batches[0].totalCents, 32550);
    assert.equal(waiting.batches[0].gifts.find((g: { donationId: string }) => g.donationId === g1).from, "Dana Giver");
    const split = waiting.batches[0].gifts.find((g: { donationId: string }) => g.donationId === g1).funds.map((f: { cents: number }) => f.cents);
    assert.deepEqual(split.sort((p: number, q: number) => p - q), [5000, 20000]);

    const chart = await ok("GET", "/chart", treasurer);
    checking = chart.accounts.find((a: { code: string }) => a.code === "1000").id;
    const dep = await ok("POST", "/deposits", treasurer, {
      churchId: other,
      createdBy: "someone else",
      depositedOn: "2026-10-08",
      bankAccountId: checking,
      gifts: [{ donationIds: [g1, g2], donationBatchId: batch }]
    });
    assert.equal(dep.totalCents, 32550);
    depositEntry = dep.entryNumber;
    assert.deepEqual((await ok("GET", "/deposits/waiting", treasurer)).batches, []);
    const twice = await call("POST", "/deposits", treasurer, { depositedOn: "2026-10-08", bankAccountId: checking, gifts: [{ donationIds: [g1] }] });
    assert.equal(twice.status, 400);
    assert.equal(twice.body.error.code, "ALREADY_DEPOSITED");

    const home = await ok("GET", "/home", treasurer);
    assert.equal(home.money.find((m: { code: string }) => m.code === "1000").balanceCents, 32550);
    assert.equal(home.toDo.undepositedCount, 0);
    const posted = home.recent.find((e: { entryNumber: number }) => e.entryNumber === depositEntry);
    assert.match(posted.postedBy, /^Pat Treasurer \(USR00000001\)$/);
    assert.equal(posted.amountCents, 32550);
  });

  it("the bank file comes in, the deposit matches its line, and a bank fee is added from its line", async () => {
    // Setup already made the bank account for Checking.
    const made = (await ok("GET", "/chart", treasurer)).bankAccounts;
    assert.equal(made.length, 1);
    assert.equal(made[0].name, "First Bank checking");
    assert.equal(made[0].last4, "4821");
    bankAccountId = made[0].id;
    assert.equal((await call("POST", "/bank/accounts", treasurer, { accountId: checking, name: "Again" })).body.error.code, "ALREADY_EXISTS");
    const csv = "Date,Description,Amount\n10/08/2026,DEPOSIT,325.50\n10/15/2026,MONTHLY SERVICE FEE,-12.00\n";
    const imp = await ok("POST", `/bank/accounts/${bankAccountId}/import`, treasurer, { fileName: "october.csv", text: csv, mapping: { date: "Date", description: "Description", amount: "Amount", dateOrder: "MDY" } });
    assert.equal(imp.added, 2);
    assert.equal(imp.matched, 1, "the deposit is the only item that fits its line, so it matches by itself");

    let lines = await ok("GET", `/bank/accounts/${bankAccountId}/lines`, treasurer);
    assert.equal(lines.lines.length, 1);
    assert.equal(lines.lines[0].description, "MONTHLY SERVICE FEE");
    const fee = lines.lines[0].id;
    const all = await ok("GET", `/bank/accounts/${bankAccountId}/lines?show=all`, treasurer);
    const depositLine = all.lines.find((l: { description: string }) => l.description === "DEPOSIT");
    assert.equal(depositLine.matches[0].entryNumber, depositEntry);

    // Unmatch and match by hand, the way the screen does it.
    await ok("POST", `/bank/lines/${depositLine.id}/unmatch`, treasurer);
    lines = await ok("GET", `/bank/accounts/${bankAccountId}/lines`, treasurer);
    assert.equal(lines.lines.length, 2);
    const item = lines.openItems.find((i: { amountCents: number }) => i.amountCents === 32550);
    await ok("POST", `/bank/lines/${depositLine.id}/match`, treasurer, { items: [{ entryId: item.entryId }] });

    const chart = await ok("GET", "/chart", treasurer);
    const bankFees = chart.accounts.find((a: { code: string }) => a.code === "5500").id;
    const general = chart.funds.find((f: { name: string }) => f.name === "General").id;
    // Added with the wrong category first: take it back, then add it the right way.
    const salaries = chart.accounts.find((a: { code: string }) => a.code === "5000")?.id ?? chart.accounts.find((a: { type: string; id: string }) => a.type === "expense" && a.id !== bankFees).id;
    await ok("POST", `/bank/lines/${fee}/post`, treasurer, { accountId: salaries, fundId: general });
    assert.equal((await call("POST", `/bank/lines/${fee}/unpost`, token(grace, "view"))).status, 403);
    await ok("POST", `/bank/lines/${fee}/unpost`, treasurer);
    assert.equal((await ok("GET", `/bank/accounts/${bankAccountId}/lines`, treasurer)).lines.length, 1, "the line waits again");
    await ok("POST", `/bank/lines/${fee}/post`, treasurer, { accountId: bankFees, fundId: general });
    lines = await ok("GET", `/bank/accounts/${bankAccountId}/lines`, treasurer);
    assert.deepEqual(lines.lines, []);
    assert.deepEqual(lines.openItems, []);
    assert.equal((await ok("GET", "/home", treasurer)).money.find((m: { code: string }) => m.code === "1000").balanceCents, 31350);
  });

  it("lists the money moved between funds, and sizes the entry once", async () => {
    const chart = await ok("GET", "/chart", treasurer);
    const general = (await ok("GET", "/status", treasurer)).settings.generalFundId;
    const bank = chart.bankAccounts[0].accountId;
    const other = chart.funds.find((f: { id: string; restriction: string; active: number }) => f.id !== general && f.restriction === "without_donor");
    if (!other) return;
    assert.equal((await call("POST", "/transfers", token(grace, "view"), {})).status, 403);
    await ok("POST", "/transfers", treasurer, { movedOn: "2026-10-20", fromAccountId: bank, fromFundId: general, toAccountId: bank, toFundId: other.id, amountCents: 2500, reason: "Camp" });
    const moved = await ok("GET", "/transfers", token(grace, "view"));
    assert.deepEqual([moved.length, Number(moved[0].amountCents), moved[0].toFund, moved[0].reason], [1, 2500, other.name, "Camp"]);
    assert.equal((await ok("GET", "/entries?limit=1", treasurer))[0].amountCents, 2500);
    await ok("POST", "/transfers", treasurer, { movedOn: "2026-10-20", fromAccountId: bank, fromFundId: other.id, toAccountId: bank, toFundId: general, amountCents: 2500, reason: "Moved back" });
  });

  it("adds a bank account in one step, and refuses a second one of the same name", async () => {
    assert.equal((await call("POST", "/bank/accounts/new", token(grace, "view"), { name: "Reserve" })).status, 403);
    assert.equal((await call("POST", "/bank/accounts/new", treasurer, { name: "Reserve", last4: "12" })).status, 400);
    const made = await ok("POST", "/bank/accounts/new", treasurer, { name: "Reserve", last4: "7714" });
    const chart = await ok("GET", "/chart", treasurer);
    const bank = chart.bankAccounts.find((b: { id: string }) => b.id === made.id);
    assert.deepEqual([bank.name, bank.last4, bank.accountId], ["Reserve", "7714", made.accountId]);
    assert.equal(chart.accounts.find((a: { id: string }) => a.id === made.accountId).type, "asset");
    assert.equal((await call("POST", "/bank/accounts/new", treasurer, { name: "reserve" })).status, 400);
  });

  it("saves a budget for the year and shows it beside what has come in so far", async () => {
    const chart = await ok("GET", "/chart", treasurer);
    const fees = chart.accounts.find((a: { name: string }) => /bank/i.test(a.name) && /fee/i.test(a.name)) ?? chart.accounts.find((a: { type: string }) => a.type === "expense");
    assert.equal((await call("POST", "/budget", token(grace, "view"), {})).status, 403);
    assert.equal((await call("POST", "/budget", treasurer, { fiscalYear: 2026, lines: [{ accountId: fees.id, yearCents: -5 }] })).status, 400);
    await ok("POST", "/budget", treasurer, { fiscalYear: 2026, lines: [{ accountId: fees.id, yearCents: 100000 }] });
    const b = await ok("GET", "/budget?fiscalYear=2026&throughMonth=10", token(grace, "view"));
    const row = b.rows.find((r: { accountId: string }) => r.accountId === fees.id);
    assert.equal(row.yearBudgetCents, 100000);
    assert.deepEqual(b.mixed, []);
    await ok("POST", "/budget", treasurer, { fiscalYear: 2026, lines: [{ accountId: fees.id, yearCents: 0 }] });
    const cleared = (await ok("GET", "/budget?fiscalYear=2026&throughMonth=10", treasurer)).rows.find((r: { accountId: string }) => r.accountId === fees.id);
    assert.equal(cleared?.yearBudgetCents ?? 0, 0);
  });

  it("setup that stopped partway can be finished by running it again", async () => {
    const half = id("CHC");
    const pat = token(half, "close");
    // What a dropped connection leaves behind: settings and the chart, but no bank account.
    await setupChurch(dbs.accounting, { churchId: half });
    const stuck = await ok("GET", "/status", pat);
    assert.equal(stuck.enabled, true);
    assert.equal(stuck.setupDone, false);
    const done = await ok("POST", "/setup", pat, { checking: { name: "Town Bank", last4: "9911" } });
    assert.equal(done.setupDone, true);
    const chart = await ok("GET", "/chart", pat);
    assert.equal(chart.bankAccounts.length, 1);
    assert.equal(chart.bankAccounts[0].name, "Town Bank");
    assert.equal((await call("POST", "/setup", pat, {})).body.error.code, "ALREADY_SET_UP");
  });

  it("a church months behind can close every finished month in one go", async () => {
    const late = id("CHD");
    const pat = token(late, "close");
    await ok("POST", "/setup", pat, {});
    await ok("POST", "/start", pat, { startDate: "2026-03-01" });
    const home = await ok("GET", "/home", pat);
    assert.equal(home.nextClose, "2026-03-31");
    assert.ok(home.closeUpTo > home.nextClose);
    const closed = await ok("POST", "/close", pat, { throughDate: home.closeUpTo, acceptWarnings: true });
    assert.equal(closed.settings.lockedThroughDate, home.closeUpTo);
    const after = await ok("GET", "/home", pat);
    assert.equal(after.nextClose, null);
    assert.equal(after.closeUpTo, null);
  });

  it("another church can't see or touch any of it", async () => {
    const stranger = token(other, "close");
    await ok("POST", "/setup", stranger, {});
    await ok("POST", "/start", stranger, { startDate: "2026-10-01" });
    assert.deepEqual((await ok("GET", "/deposits", stranger)), []);
    // Each church sees its own entries only (the other church has one gift of its own).
    const theirs = (await ok("GET", "/entries", stranger)).map((e: { id: string }) => e.id);
    const ours = (await ok("GET", "/entries", treasurer)).map((e: { id: string }) => e.id);
    assert.equal(theirs.length, 1);
    assert.ok(ours.length >= 3);
    assert.deepEqual(theirs.filter((x: string) => ours.includes(x)), []);
    assert.equal((await call("GET", `/bank/accounts/${bankAccountId}/lines`, stranger)).status, 404);
    const deposits = await ok("GET", "/deposits", treasurer);
    const stolen = await call("POST", `/deposits/${deposits[0].id}/void`, stranger, { reason: "not mine" });
    assert.notEqual(stolen.status, 200);
    const mine = await ok("GET", "/deposits", treasurer);
    assert.equal(mine[0].voidEntryId, null, "the deposit still stands");
    const entries = await ok("GET", "/entries", treasurer);
    assert.equal((await call("GET", `/entries/${entries[0].id}`, stranger)).status, 404);
    // Posting with this church's bank account into the other church's books is refused.
    const cross = await call("POST", "/deposits", stranger, { depositedOn: "2026-10-09", bankAccountId: checking, other: [] });
    assert.equal(cross.status, 400);
  });

  it("checks the books against the October bank statement", async () => {
    const path = `/bank/accounts/${bankAccountId}/reconciliation`;
    assert.deepEqual(await ok("GET", path, treasurer), { last: null, open: null });
    assert.equal((await call("POST", path, token(grace, "view"), { statementEndDate: "2026-10-31", statementEndCents: 1 })).status, 403);
    assert.equal((await call("POST", path, treasurer, { statementEndDate: "2026-10-31", statementEndCents: 12.5 })).body.error.code, "BAD_AMOUNT");
    // A wrong statement balance: it says by how much, and can't be finished.
    const wrong = await ok("POST", path, treasurer, { statementEndDate: "2026-10-31", statementEndCents: 30000 });
    const books = wrong.startingCents + wrong.clearedCents; // what the matched lines say the bank holds
    assert.equal(books, 32550 - 1200, "the deposit and the bank fee, both matched, are ticked for us");
    assert.equal(wrong.differenceCents, 30000 - books);
    assert.equal((await ok("GET", path, treasurer)).open.reconciliation.id, wrong.reconciliation.id);
    const early = await call("POST", `/bank/reconciliations/${wrong.reconciliation.id}/finish`, treasurer);
    assert.equal(early.body.error.code, "DOESNT_BALANCE");
    assert.equal((await call("POST", path, treasurer, { statementEndDate: "2026-10-31", statementEndCents: books })).body.error.code, "ALREADY_OPEN");
    assert.equal((await call("POST", `/bank/reconciliations/${wrong.reconciliation.id}/abandon`, token(other, "close"))).status, 404, "another church can't touch it");
    await ok("POST", `/bank/reconciliations/${wrong.reconciliation.id}/abandon`, treasurer);
    // The right balance agrees straight away.
    const right = await ok("POST", path, treasurer, { statementEndDate: "2026-10-31", statementEndCents: books });
    assert.equal(right.differenceCents, 0);
    const done = await ok("POST", `/bank/reconciliations/${right.reconciliation.id}/finish`, treasurer);
    assert.equal(done.reconciliation.status, "done");
    const after = await ok("GET", path, treasurer);
    assert.equal(after.open, null);
    assert.equal(after.last.statementEndDate, "2026-10-31");
    const review = await ok("GET", "/close/review?through=2026-10-31", treasurer);
    assert.equal(review.checks.find((c: { key: string }) => c.key === "bank").status, "ok");
  });

  it("closes October, then refuses anything dated in it, with a message a treasurer can read", async () => {
    const review = await ok("GET", "/close/review?through=2026-10-31", treasurer);
    assert.equal(review.canClose, true);
    assert.equal(review.checks.find((c: { key: string }) => c.key === "ledger").status, "ok");
    const first = await call("POST", "/close", treasurer, { throughDate: "2026-10-31" });
    if (first.status !== 200) {
      assert.equal(first.body.error.code, "WARNINGS");
      await ok("POST", "/close", treasurer, { throughDate: "2026-10-31", acceptWarnings: true });
    }
    assert.equal((await ok("GET", "/status", treasurer)).settings.lockedThroughDate, "2026-10-31");
    const chart = await ok("GET", "/chart", treasurer);
    const other4900 = chart.accounts.find((a: { code: string }) => a.code === "4900").id;
    const general = chart.funds.find((f: { name: string }) => f.name === "General").id;
    const closed = await call("POST", "/deposits", treasurer, { depositedOn: "2026-10-20", bankAccountId: checking, other: [{ accountId: other4900, fundId: general, amountCents: 5000, memo: "Hall rent" }] });
    assert.equal(closed.status, 400);
    assert.match(closed.body.error.message, /closed/i);
    await ok("POST", "/deposits", treasurer, { depositedOn: "2026-11-02", bankAccountId: checking, other: [{ accountId: other4900, fundId: general, amountCents: 5000, memo: "Hall rent" }] });
    const history = await ok("GET", "/close/history", treasurer);
    assert.equal(history[0].action, "close");
    assert.match(history[0].doneBy, /Pat Treasurer/);
    const funds = await ok("GET", "/reports/funds?from=2026-10-01&to=2026-11-30", treasurer);
    assert.equal(funds.funds.find((f: { name: string }) => f.name === "Missions").closingCents, 5000);
    assert.equal(funds.funds.find((f: { name: string }) => f.name === "General").closingCents, 27550 - 1200 + 5000);
  });
});

describe("accounting router rules (no database)", () => {
  it("edit and close include view; view alone can't record or close", () => {
    const user = (keys: string[]) => ({ checkAccess: (p: { contentType: string; action: string }) => keys.includes(`${p.contentType}__${p.action}`) }) as Pick<AuthenticatedUser, "checkAccess">;
    assert.equal(allowed(user([]), "view"), false);
    assert.equal(allowed(user(["Accounting__Edit"]), "view"), true);
    assert.equal(allowed(user(["Accounting__Close"]), "view"), true);
    assert.equal(allowed(user(["Accounting__View"]), "edit"), false);
    assert.equal(allowed(user(["Accounting__Edit"]), "close"), false);
    assert.equal(allowed(user(["Donations__Edit"]), "view"), false);
  });

  it("a ledger refusal is shown as written; anything else is hidden", () => {
    assert.deepEqual(errorReply(new LedgerError("PERIOD_LOCKED", "the books are closed through 2026-10-31")), { status: 400, body: { error: { code: "PERIOD_LOCKED", message: "the books are closed through 2026-10-31" } } });
    assert.equal(errorReply(new LedgerError("NOT_FOUND", "no such bank line for this church")).status, 404);
    const hidden = errorReply(new Error("ER_ACCESS_DENIED for user root@10.0.0.4"));
    assert.equal(hidden.status, 500);
    assert.doesNotMatch(JSON.stringify(hidden.body), /root|10\.0/);
  });

  it("names who acted, within the 64 characters an entry keeps", () => {
    assert.equal(whoIs({ id: "USR00000001", firstName: "Pat", lastName: "Treasurer", email: "p@x.org" }), "Pat Treasurer (USR00000001)");
    assert.equal(whoIs({ id: "USR00000001", firstName: "", lastName: "", email: "p@x.org" }), "p@x.org (USR00000001)");
    const long = whoIs({ id: "USR00000001", firstName: "x".repeat(300), lastName: "", email: "" });
    assert.ok(long.length <= 64);
    assert.ok(long.endsWith("(USR00000001)"), "the exact id survives a long name");
  });

  it("keeps SQL and its values out of the error log", () => {
    const logged = JSON.stringify(safeError(Object.assign(new Error("Duplicate entry 'Jane Donor'"), { code: "ER_DUP_ENTRY", sql: "insert into x values ('Jane Donor', 50000)" })));
    assert.ok(!logged.includes("Jane Donor") && !logged.includes("50000"));
    assert.match(logged, /ER_DUP_ENTRY/);
    assert.match(JSON.stringify(safeError(new Error("plain problem"))), /plain problem/);
  });

  it("answers 503, not a crash, on a server with no accounting database", async () => {
    setAccountingPoolsForTests({});
    const app = express();
    app.use("/accounting", createAccountingRouter({ authenticate: async (req) => fakeUser(req.headers.authorization) }));
    const s = app.listen(0);
    try {
      const res = await fetch(`http://127.0.0.1:${(s.address() as AddressInfo).port}/accounting/status`, { headers: { authorization: `Bearer ${token("CHURCH00001", "view")}` } });
      assert.equal(res.status, 503);
    } finally { await new Promise((r) => s.close(r)); }
  });

  it("an auth check that throws reads as not logged in, never as a server error", async () => {
    const app = express();
    app.use("/accounting", createAccountingRouter({ authenticate: async () => { throw new Error("jwt malformed"); } }));
    const s = app.listen(0);
    try {
      const res = await fetch(`http://127.0.0.1:${(s.address() as AddressInfo).port}/accounting/status`);
      assert.equal(res.status, 401);
    } finally { await new Promise((r) => s.close(r)); }
  });

  it("an entry's size is the money that moved, once", () => {
    const l = (amountCents: number, accountType: string) => ({ amountCents, accountType });
    assert.equal(entrySize([l(5000, "net_assets"), l(-5000, "asset"), l(5000, "asset"), l(-5000, "net_assets")]), 5000, "a move between funds");
    assert.equal(entrySize([l(1200, "expense"), l(-1200, "asset")]), 1200, "a payment");
    assert.equal(entrySize([l(81200, "asset"), l(50000, "asset"), l(-131200, "income")]), 131200, "a deposit in two funds");
    assert.equal(entrySize([l(300, "net_assets"), l(-300, "net_assets")]), 300, "a release touches no bank account");
  });

  it("a year's budget spreads over twelve months to the cent", () => {
    assert.deepEqual(spreadYear(120000), Array(12).fill(10000));
    const odd = spreadYear(100000);
    assert.equal(odd.reduce((a, b) => a + b, 0), 100000);
    assert.deepEqual([odd[0], odd[11]], [8333, 8337]);
    assert.deepEqual(spreadYear(0), Array(12).fill(0));
  });

  it("the nightly job runs once a day, after 9 in the morning UTC", () => {
    assert.equal(nightlyDue(new Date("2026-12-14T08:59:00Z"), null), false);
    assert.equal(nightlyDue(new Date("2026-12-14T09:00:00Z"), null), true);
    assert.equal(nightlyDue(new Date("2026-12-14T15:00:00Z"), "2026-12-14"), false);
    assert.equal(nightlyDue(new Date("2026-12-15T09:30:00Z"), "2026-12-14"), true);
  });

  it("month ends", () => {
    assert.equal(monthEnd("2027-02-10"), "2027-02-28");
    assert.equal(monthEnd("2028-02-10"), "2028-02-29");
    assert.equal(monthEnd("2027-12-31"), "2027-12-31");
  });
});
