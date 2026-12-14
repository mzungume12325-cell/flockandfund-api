import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import express from "express";
import type { AuthenticatedUser } from "@churchapps/apihelper";
import { setAccountingPoolsForTests } from "../AccountingDb.js";
import { createAccountingRouter } from "../AccountingRouter.js";
import { setupChurch } from "../core/setup/setupChurch.js";
import { createFund } from "../core/setup/fundsAndAccounts.js";
import { createTestDbs, id, mysqlReachable, type TestDbs } from "./testDb.js";

// Bringing ChurchTrac books in over HTTP: the file goes with each request, the church comes from
// the login, previews post nothing, importing needs Edit and undoing needs Close.
// The file layout is our assumption until a real ChurchTrac export arrives (see BooksImport.ts).

const reachable = await mysqlReachable();
if (!reachable) console.warn("⚠️  ChurchTrac import tests skipped: no MySQL at 127.0.0.1:3306");

type Role = "view" | "edit" | "close";
const PERMS: Record<Role, string[]> = {
  view: ["Accounting__View"],
  edit: ["Accounting__View", "Accounting__Edit"],
  close: ["Accounting__View", "Accounting__Edit", "Accounting__Close"]
};
const token = (churchId: string, role: Role) => `${churchId}|USR00000001|${role}`;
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

// Date, Ref, Payee, Account, Type, Category, Fund, Memo, Amount, Total, Cleared (no header row).
const SEARCH = [
  "10/28/2026,1101,City Water,Checking,Expense,Utilities,General Fund,,-84.10,-84.10,",
  "11/01/2026,,Sunday deposit,Checking,Deposit,Tithes & Offerings,General Fund,,900.00,1000.00,R",
  "11/01/2026,,Sunday deposit,Checking,Deposit,Missions Giving,Missions,,100.00,1000.00,R",
  "11/05/2026,1102,Ameren,Checking,Expense,Utilities,General Fund,,-120.00,-120.00,",
  "11/09/2026,,To savings,Checking,Account Transfer,,General Fund,,-200.00,-200.00,",
  "11/09/2026,,From checking,Savings,Account Transfer,,General Fund,,200.00,200.00,"
].join("\n") + "\n";
const COLUMNS = { date: 0, ref: 1, payee: 2, account: 3, type: 4, category: 5, fund: 6, memo: 7, amount: 8, total: 9, cleared: 10 };

let dbs: TestDbs;
let server: Server;
let base = "";
async function call(method: "GET" | "POST", path: string, auth: string, body?: unknown) {
  const res = await fetch(base + path, { method, headers: { authorization: `Bearer ${auth}`, ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: (await res.json()) as any }; // eslint-disable-line @typescript-eslint/no-explicit-any
}
const ok = async (method: "GET" | "POST", path: string, auth: string, body?: unknown) => {
  const r = await call(method, path, auth, body);
  assert.equal(r.status, 200, `${method} ${path} → ${r.status} ${JSON.stringify(r.body)}`);
  return r.body;
};

describe("bringing in ChurchTrac books over HTTP", { skip: !reachable }, () => {
  const church = id("CHT");
  const treasurer = token(church, "close");
  const acct: Record<string, string> = {};
  let general = "";
  let missions = "";
  let mapping: { accounts: Record<string, string>; categories: Record<string, string>; funds: Record<string, string> };

  before(async () => {
    dbs = await createTestDbs();
    setAccountingPoolsForTests({ accounting: dbs.accounting, giving: dbs.b1, membership: dbs.b1 });
    const app = express();
    app.use(express.json({ limit: "50mb" }));
    app.use("/accounting", createAccountingRouter({ authenticate: async (req) => fakeUser(req.headers.authorization) }));
    server = app.listen(0);
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/accounting`;
    general = (await setupChurch(dbs.accounting, { churchId: church, timeZone: "America/Chicago" })).generalFundId;
    missions = await createFund(dbs.accounting, { churchId: church, name: "Missions", restriction: "with_donor" });
    for (const a of await dbs.accounting.selectFrom("acctAccounts").select(["id", "code"]).where("churchId", "=", church).execute()) acct[a.code] = a.id;
    mapping = {
      accounts: { Checking: acct["1000"], Savings: acct["1010"] },
      categories: { "Tithes & Offerings": acct["4000"], "Missions Giving": acct["4100"], Utilities: acct["5300"] },
      funds: { "General Fund": general, Missions: missions }
    };
  });
  after(async () => {
    await new Promise((r) => server.close(r));
    setAccountingPoolsForTests({});
    await dbs.close();
  });

  it("reads the file: names to match, and the check not yet cashed before the start day", async () => {
    const r = await ok("POST", "/import/books/read", treasurer, { text: SEARCH, columns: COLUMNS, mapping, cutoverDate: "2026-10-31" });
    assert.equal(r.transactions, 5);
    assert.deepEqual(r.names.accounts.map((x: { name: string }) => x.name), ["Checking", "Savings"]);
    assert.deepEqual(r.uncashed.map((x: { amountCents: number; ref: string }) => [x.amountCents, x.ref]), [[8410, "1101"]]);
    const report = await ok("POST", "/import/books/report", treasurer, { text: "Assets,,\n,Checking,\"1,000.00\"\nTotal Assets,,\"1,000.00\"\n" });
    assert.deepEqual(report.lines, [{ name: "Checking", cents: 100000 }]);
  });

  it("opens the books from the Balance Sheet and Fund Sheet (Close permission), after a preview", async () => {
    const body = {
      accounts: [{ accountId: acct["1000"], cents: 300000 }, { accountId: acct["1010"], cents: 50000 }],
      funds: [{ fundId: general, cents: 320000 }, { fundId: missions, cents: 30000 }],
      mainAccountId: acct["1000"],
      cutoverDate: "2026-10-31",
      cutoverItems: [{ kind: "outstanding_check", accountId: acct["1000"], itemDate: "2026-10-28", amountCents: 8410, payeeOrMemo: "City Water", checkNumber: "1101" }],
      statementBalances: [{ accountId: acct["1000"], amountCents: 308410 }]
    };
    const preview = await ok("POST", "/import/books/opening/preview", token(church, "edit"), body);
    assert.equal(preview.balances.length, 3);
    assert.equal((await call("POST", "/import/books/opening", token(church, "edit"), body)).status, 403);
    const r = await ok("POST", "/import/books/opening", treasurer, body);
    assert.equal(r.entryNumber, 1);
    assert.equal(r.items, 1);
  });

  it("previews with the check, posts nothing, then imports once (Edit permission), and lists the import", async () => {
    const totals = {
      incomeStatement: { from: "2026-11-01", to: "2026-11-30", categories: [{ name: "Tithes & Offerings", cents: 90000 }, { name: "Missions Giving", cents: 10000 }, { name: "Utilities", cents: 12000 }] },
      fundSheet: { asOf: "2026-11-30", funds: [{ name: "General Fund", cents: 398000 }, { name: "Missions", cents: 40000 }] }
    };
    const p = await ok("POST", "/import/books/preview", token(church, "edit"), { text: SEARCH, columns: COLUMNS, mapping, totals });
    assert.deepEqual([p.counts.ready, p.counts.before_start], [3, 1]);
    assert.equal(p.check.ok, true, JSON.stringify(p.check));
    assert.ok(p.rows[1].entryLines.some((l: { accountName: string; fundName: string }) => l.accountName === "Designated gifts" && l.fundName === "Missions"));
    assert.equal((await call("POST", "/import/books", token(church, "view"), { text: SEARCH, columns: COLUMNS, mapping })).status, 403);
    const r = await ok("POST", "/import/books", token(church, "edit"), { text: SEARCH, columns: COLUMNS, mapping });
    assert.equal(r.posted, 3);
    const again = await ok("POST", "/import/books", token(church, "edit"), { text: SEARCH, columns: COLUMNS, mapping });
    assert.equal(again.posted, 0);
    const check = await ok("POST", "/import/books/check", token(church, "edit"), { mapping, totals });
    assert.equal(check.ok, true);
    const list = await ok("GET", "/import/books", token(church, "view"));
    assert.equal(list.length, 1);
    assert.equal(list[0].entries, 3);
    assert.match(list[0].importedBy, /^Pat Treasurer/);
  });

  it("undoing needs Close, and another church's login sees and undoes nothing", async () => {
    const [imp] = await ok("GET", "/import/books", treasurer);
    assert.equal((await call("POST", `/import/books/${imp.importId}/undo`, token(church, "edit"), { reason: "x" })).status, 403);
    const other = await call("POST", `/import/books/${imp.importId}/undo`, token(id("CHO"), "close"), { reason: "x" });
    assert.notEqual(other.status, 200);
    const r = await ok("POST", `/import/books/${imp.importId}/undo`, treasurer, { reason: "wrong file" });
    assert.equal(r.undone, 3);
  });

  it("a row with a problem is explained, not posted", async () => {
    const bad = await call("POST", "/import/books", treasurer, { text: SEARCH, columns: COLUMNS, mapping: { ...mapping, categories: {} } });
    assert.equal(bad.status, 400);
    assert.equal(bad.body.error.code, "NOT_MAPPED");
    const unreadable = await call("POST", "/import/books/read", treasurer, { text: "hello,world\n1,2\n", columns: COLUMNS });
    assert.equal(unreadable.status, 400);
  });
});
