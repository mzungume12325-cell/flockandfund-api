/** The queries themselves, against a pretend database: which day they ask for, and how they name a week. */
import "reflect-metadata";
import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import { DummyDriver, Kysely, MysqlAdapter, MysqlIntrospector, MysqlQueryCompiler, type CompiledQuery } from "kysely";

process.env.TZ = "UTC";

let ran: CompiledQuery[] = [];
let rows: unknown[] = [];
class PretendDriver extends DummyDriver {
  async acquireConnection() {
    return { executeQuery: async (query: CompiledQuery) => { ran.push(query); return { rows: rows as never[] }; }, streamQuery: async function* () { yield* []; } };
  }
}
const db = new Kysely<never>({ dialect: { createAdapter: () => new MysqlAdapter(), createDriver: () => new PretendDriver(), createIntrospector: (k) => new MysqlIntrospector(k), createQueryCompiler: () => new MysqlQueryCompiler() } });
mock.module("../../db/index.js", { exports: { getDb: () => db } });
mock.module("@churchapps/apihelper", { exports: { UniqueIdHelper: { shortId: () => "vis_gen" }, DateHelper: {} } });

const { VisitRepo } = await import("../VisitRepo.js");
const { AttendanceRepo } = await import("../AttendanceRepo.js");

describe("VisitRepo on the church's day", () => {
  beforeEach(() => { ran = []; rows = []; });

  it("asks for the day it is given", async () => {
    const repo = new VisitRepo();
    await repo.loadByCodeToday("c1", "ABCD", ["2026-12-23"]);
    await repo.loadActiveTodayByPeople("c1", ["p1"], ["2026-12-23"]);
    await repo.countActiveByGroupToday("c1", ["g1"], "2026-12-23", ["p1"]);
    await repo.loadActiveByServiceToday("c1", "s1", "2026-12-23");
    assert.equal(ran.length, 4);
    for (const q of ran) assert.ok(q.parameters.includes("2026-12-23"), q.sql);
    assert.deepEqual(await repo.loadLastLoggedDate("c1", "s1", ["p1"], "2026-12-23"), new Date(2026, 11, 23));
  });

  it("keeps a streak on a Sunday evening, when it is already Monday (a new ISO week) in UTC", async () => {
    rows = [{ personId: "p1", yw: 202651 }, { personId: "p1", yw: 202650 }];
    assert.deepEqual(await new VisitRepo().loadConsecutiveWeekStreaks("c1", ["p1"], "2026-12-20"), { p1: 2 });
    assert.deepEqual(await new VisitRepo().loadConsecutiveWeekStreaks("c1", ["p1"], "2026-12-21"), { p1: 0 });
  });
});

describe("AttendanceRepo.loadTrend", () => {
  // STR_TO_DATE('%X %V %W') gives NULL for the days before a year's first Sunday, which broke the group Health tab.
  it("names each week by the Sunday on or before the visit, and groups by that alone", async () => {
    ran = []; rows = [];
    await new AttendanceRepo().loadTrend("c1", "0", "0", "0", "g1");
    const week = "DATE_SUB(DATE(v.visitDate), INTERVAL DAYOFWEEK(v.visitDate)-1 DAY)";
    assert.ok(ran[0].sql.startsWith(`SELECT ${week} AS week`), ran[0].sql);
    assert.ok(ran[0].sql.endsWith(`GROUP BY ${week} ORDER BY ${week}`), ran[0].sql);
  });
});
