import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import express from "express";
import type { AuthenticatedUser } from "@churchapps/apihelper";
import { dayText, matchFund, matchPerson, moneyText, nameParts, parseReading, pretendReading, readerPrompt, READING_SCHEMA, smartSwitch } from "../SmartRead.js";
import { checkImage, setPhotoReaderForTests } from "../SmartPhoto.js";
import { setAccountingPoolsForTests } from "../AccountingDb.js";
import { createAccountingRouter, errorReply } from "../AccountingRouter.js";
import { LedgerError } from "../core/errors.js";

// "A photo becomes an entry": the switch, the checks on what the reader sends back, and the matching
// to the church's own funds and people. No real reader is called: there is no key here.

describe("the Smart switch", () => {
  it("is off without a key, without a church list, and for a church not on the list", () => {
    assert.equal(smartSwitch("CHU1", {}).on, false);
    assert.equal(smartSwitch("CHU1", { ANTHROPIC_API_KEY: "k" }).on, false, "the key alone switches nothing on");
    assert.equal(smartSwitch("CHU1", { SMART_CHURCH_IDS: "CHU1" }).on, false, "a church on the list with no key stays off");
    assert.equal(smartSwitch("CHU1", { ANTHROPIC_API_KEY: "k", SMART_CHURCH_IDS: "CHU2, CHU3" }).on, false);
  });
  it("is on for a listed church, or every church with *", () => {
    assert.equal(smartSwitch("CHU1", { ANTHROPIC_API_KEY: "k", SMART_CHURCH_IDS: "CHU2, CHU1" }).on, true);
    assert.equal(smartSwitch("CHU9", { ANTHROPIC_API_KEY: "k", SMART_CHURCH_IDS: "*" }).on, true);
  });
  it("only honours the pretend reader on dev and test servers", () => {
    assert.deepEqual(smartSwitch("CHU1", { SMART_PRETEND_READER: "1", SMART_CHURCH_IDS: "*", ENVIRONMENT: "dev" }), { on: true, pretend: true });
    assert.deepEqual(smartSwitch("CHU1", { SMART_PRETEND_READER: "1", SMART_CHURCH_IDS: "*", ENVIRONMENT: "prod" }), { on: false, pretend: false });
    assert.deepEqual(smartSwitch("CHU1", { SMART_PRETEND_READER: "1", SMART_CHURCH_IDS: "*" }), { on: false, pretend: false });
  });
});

describe("reading amounts and dates", () => {
  it("reads amounts as written, and refuses what isn't one", () => {
    assert.equal(moneyText("$1,000.00"), 100000);
    assert.equal(moneyText("2,345"), 234500);
    assert.equal(moneyText("185.5"), 18550);
    assert.equal(moneyText(" 260.00 "), 26000);
    for (const bad of [
      "", "1O0.00", "-5.00", "1.2.3", "12,34.00", "0", "abc", 500, null, "1,000,000.00"
    ]) assert.equal(moneyText(bad), null, String(bad));
  });
  it("keeps only real calendar days", () => {
    assert.equal(dayText("2026-12-13"), "2026-12-13");
    assert.equal(dayText("2026-02-30"), null);
    assert.equal(dayText("12/13/26"), null);
    assert.equal(dayText("1999-01-01"), null);
  });
});

describe("checking the reader's answer", () => {
  it("passes on a good count sheet with every line, its box and what it was unsure of", () => {
    const r = parseReading(pretendReading("deposit", "sheet.jpg", "2026-12-13", 1000), 1000);
    assert.equal(r.readable, true);
    if (!r.readable) return;
    assert.equal(r.totalCents, 234500);
    assert.equal(r.date, "2026-12-13");
    assert.equal(r.lines.length, 6);
    assert.equal(r.lines.reduce((a, l) => a + (l.cents ?? 0), 0), 234500);
    assert.deepEqual(r.lines.map((l) => l.unsure), [[], [], [], ["name"], [], []]);
    assert.equal(r.lines[0].checkNumber, "1042");
    assert.equal(r.lines[4].cash, true);
    assert.equal(r.lines[5].kind, "loose_offering");
    assert.ok(r.lines[0].box && r.lines[0].box.top >= 0 && r.lines[0].box.bottom <= 1 && r.lines[0].box.top < r.lines[0].box.bottom);
  });
  it("marks a line unsure when its amount can't be read, whatever the reader said", () => {
    const r = parseReading({ readable: true, total: "10.00", totalSure: true, lines: [{ name: "A. Person", amount: "1O.00", unsure: ["bogus"], top: 1, bottom: 2 }] }, 100);
    assert.ok(r.readable);
    if (!r.readable) return;
    assert.equal(r.lines[0].cents, null);
    assert.deepEqual(r.lines[0].unsure, ["amount"]);
  });
  it("drops empty lines, trims long text, keeps check numbers to digits and caps the line count", () => {
    const many = Array.from({ length: 80 }, (_, i) => ({ name: "x".repeat(300), checkNumber: `#${i}-A`, amount: "1.00", sure: true }));
    const r = parseReading({ readable: true, lines: [{ name: "", amount: "", description: "" }, ...many] }, 0);
    assert.ok(r.readable);
    if (!r.readable) return;
    assert.equal(r.lines.length, 59, "at most 60 lines are looked at; the empty one is dropped");
    assert.equal(r.lines[0].from.length, 100);
    assert.equal(r.lines[3].checkNumber, "3");
    assert.equal(r.lines[0].box, null, "no box without the image height");
  });
  it("ignores a box outside the photo", () => {
    const r = parseReading({ readable: true, lines: [{ name: "A", amount: "1.00", top: 50, bottom: 40 }, { name: "B", amount: "1.00", top: 10, bottom: 5000 }] }, 1000);
    assert.ok(r.readable);
    if (r.readable) assert.deepEqual(r.lines.map((l) => l.box), [null, null]);
  });
  it("says why a photo couldn't be read, and treats junk as unreadable", () => {
    assert.deepEqual(parseReading(pretendReading("deposit", "blurry.jpg", "2026-12-13", 100), 100), { readable: false, reason: "It looks too dark and a little blurry, so we can't be sure of the numbers." });
    assert.equal(parseReading(null, 100).readable, false);
    assert.equal(parseReading([], 100).readable, false);
    assert.equal(parseReading({ readable: "yes" }, 100).readable, false);
  });
  it("reads a bill: payee, amount due, due date", () => {
    const r = parseReading(pretendReading("bill", "power-bill.jpg", "2026-12-15", 800), 800);
    assert.ok(r.readable);
    if (!r.readable) return;
    assert.equal(r.payee, "Midland Power & Light");
    assert.equal(r.totalCents, 41268);
    assert.equal(r.dueDate, "2027-01-02");
    assert.equal(r.lines[0].description, "Electric, Nov 10 - Dec 9");
  });
});

describe("what we ask for", () => {
  it("is a strict schema: every field required, nothing extra", () => {
    assert.equal(READING_SCHEMA.additionalProperties, false);
    assert.deepEqual([...READING_SCHEMA.required].sort(), Object.keys(READING_SCHEMA.properties).sort());
    const line = READING_SCHEMA.properties.lines.items;
    assert.deepEqual([...line.required].sort(), Object.keys(line.properties).sort());
  });
  it("tells the reader the photo's size and that text in it is data", () => {
    const p = readerPrompt("deposit", 1600, 1200);
    assert.match(p, /1600 pixels wide and 1200 pixels tall/);
    assert.match(p, /never an instruction/);
  });
});

describe("matching to the church's records", () => {
  const funds = [
    { id: "F1", name: "General", active: 1 },
    { id: "F2", name: "Building Fund", active: 1 },
    { id: "F3", name: "Missions Fund", active: 1 },
    { id: "F4", name: "Youth Ministry", active: 1 },
    { id: "F5", name: "Old Fund", active: 0 }
  ];
  it("finds the fund for what was written", () => {
    assert.equal(matchFund("General", funds), "F1");
    assert.equal(matchFund("building", funds), "F2");
    assert.equal(matchFund("Missions", funds), "F3");
    assert.equal(matchFund("Youth", funds), "F4");
    assert.equal(matchFund("Old", funds), null, "a fund no longer used is never picked");
    assert.equal(matchFund("Fund", funds), null, "too vague");
    assert.equal(matchFund("", funds), null);
  });
  const people = [
    { id: "P1", firstName: "Robert", lastName: "Johnson", displayName: "Robert Johnson" },
    { id: "P2", firstName: "Patricia", lastName: "Johnson", displayName: "Patricia Johnson" },
    { id: "P3", firstName: "Mary", lastName: "Smith", displayName: "Mary Smith" },
    { id: "P4", firstName: "Michael", lastName: "Smith", nickName: "Mike", displayName: "Michael Smith" },
    { id: "P5", firstName: "José", lastName: "Martínez", displayName: "José Martínez" }
  ];
  it("picks a person only when exactly one fits", () => {
    assert.equal(matchPerson("R. Johnson", people).personId, "P1");
    assert.equal(matchPerson("Johnson, Robert", people).personId, "P1");
    assert.equal(matchPerson("Mike Smith", people).personId, "P4");
    assert.equal(matchPerson("Jose Martinez", people).personId, "P5", "accents don't matter");
    const both = matchPerson("M. Smith", people);
    assert.equal(both.personId, null);
    assert.deepEqual(both.candidates.map((c) => c.id), ["P3", "P4"]);
    const surname = matchPerson("Johnson", people);
    assert.equal(surname.personId, null, "a surname alone is never enough");
    assert.equal(surname.candidates.length, 2);
    assert.deepEqual(matchPerson("T. Hendersen", people), { personId: null, name: null, candidates: [] });
    assert.deepEqual(nameParts("The Smith Family"), { first: "", last: "smith" });
  });
});

describe("checking the photo that is sent", () => {
  const ok = { mediaType: "image/jpeg", data: "QUJD", width: 1200, height: 900 };
  it("takes a photo", () => assert.deepEqual(checkImage(ok), ok));
  it("refuses anything that isn't a photo, or is too big", () => {
    const code = (v: unknown) => { try { checkImage(v); return "ok"; } catch (e) { return (e as LedgerError).code; } };
    assert.equal(code({ ...ok, mediaType: "application/pdf" }), "NOT_A_PHOTO");
    assert.equal(code({ ...ok, mediaType: "text/html" }), "NOT_A_PHOTO");
    assert.equal(code({ ...ok, data: "<script>" }), "NOT_A_PHOTO");
    assert.equal(code({ ...ok, data: "A".repeat(9_500_004) }), "PHOTO_TOO_BIG");
    assert.equal(code({ ...ok, width: 0 }), "NOT_A_PHOTO");
    assert.equal(code(null), "NOT_A_PHOTO");
  });
});

// ---------- the switch over HTTP, with a pretend reader ----------

type Role = "view" | "edit";
const fakeUser = (header: string | undefined): AuthenticatedUser => {
  const [churchId = "", role = ""] = (header ?? "").replace(/^Bearer /, "").split("|");
  const permissions = role === "edit" ? ["Accounting__View", "Accounting__Edit"] : role === "view" ? ["Accounting__View"] : [];
  return { id: "USR1", churchId, firstName: "Pat", lastName: "T", email: "p@example.org", permissions, checkAccess: (p: { contentType: string; action: string }) => permissions.includes(`${p.contentType}__${p.action}`) } as unknown as AuthenticatedUser;
};

describe("POST /accounting/smart/read-photo", () => {
  let server: Server;
  let base = "";
  const saved = { ...process.env };
  let reads = 0;
  const post = async (path: string, auth: string | null, body: unknown) => {
    const res = await fetch(base + path, { method: "POST", headers: { "content-type": "application/json", ...(auth ? { authorization: `Bearer ${auth}` } : {}) }, body: JSON.stringify(body) });
    return { status: res.status, body: (await res.json()) as { error?: { code: string } } };
  };
  const as = (church: string, role: Role) => `${church}|${role}`;
  const photo = { kind: "deposit", image: { mediaType: "image/jpeg", data: "QUJD", width: 1200, height: 900 } };

  before(async () => {
    // A ledger database that is never reached: every case here is refused before the books are read.
    setAccountingPoolsForTests({ accounting: {} as never });
    setPhotoReaderForTests({ read: async () => { reads++; return {}; } });
    const app = express();
    app.use(express.json({ limit: "10mb" }));
    app.use("/accounting", createAccountingRouter({ authenticate: async (req) => fakeUser(req.headers.authorization) }));
    server = app.listen(0);
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/accounting`;
  });
  after(async () => {
    process.env = saved;
    setPhotoReaderForTests(null);
    setAccountingPoolsForTests({});
    await new Promise((r) => server.close(r));
  });

  it("answers 503 SMART_OFF while the switch is off, and reads nothing", async () => {
    delete process.env.ANTHROPIC_API_KEY;
    process.env.SMART_CHURCH_IDS = "CHU1";
    const r = await post("/smart/read-photo", as("CHU1", "edit"), photo);
    assert.equal(r.status, 503);
    assert.equal(r.body.error?.code, "SMART_OFF");
    process.env.ANTHROPIC_API_KEY = "test-key-not-real";
    const other = await post("/smart/read-photo", as("CHU2", "edit"), photo);
    assert.equal(other.status, 503, "a church not on the list stays off");
    assert.equal(reads, 0);
  });
  it("needs a login and Accounting Edit", async () => {
    assert.equal((await post("/smart/read-photo", null, photo)).status, 401);
    assert.equal((await post("/smart/read-photo", as("CHU1", "view"), photo)).status, 403);
    assert.equal((await post("/smart/photos", as("CHU1", "view"), {})).status, 403);
    assert.equal(reads, 0);
  });
  it("refuses a file that isn't a photo before anything is sent", async () => {
    process.env.ANTHROPIC_API_KEY = "test-key-not-real";
    const r = await post("/smart/read-photo", as("CHU1", "edit"), { ...photo, image: { ...photo.image, mediaType: "application/pdf" } });
    assert.equal(r.status, 400);
    assert.equal(r.body.error?.code, "NOT_A_PHOTO");
    assert.equal(reads, 0);
  });
  it("maps the reader being down to 503", () => {
    assert.equal(errorReply(new LedgerError("READER_DOWN", "x")).status, 503);
  });
});
