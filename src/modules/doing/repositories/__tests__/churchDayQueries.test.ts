import "reflect-metadata";
import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import { DummyDriver, Kysely, MysqlAdapter, MysqlIntrospector, MysqlQueryCompiler, type CompiledQuery } from "kysely";

// Compiles the real SQL without a database.
let queries: CompiledQuery[] = [];
const db = new Kysely({
  dialect: { createAdapter: () => new MysqlAdapter(), createDriver: () => new DummyDriver(), createIntrospector: (k) => new MysqlIntrospector(k), createQueryCompiler: () => new MysqlQueryCompiler() },
  log: (e) => { queries.push(e.query); }
});
mock.module("../../db/index.js", { exports: { getDb: () => db } });
mock.module("@churchapps/apihelper", { exports: { UniqueIdHelper: { shortId: () => "gen" } } });

const { PlanRepo } = await import("../PlanRepo.js");
const { BlockoutDateRepo } = await import("../BlockoutDateRepo.js");

// The live database's day is already tomorrow after 6 PM in Chicago.
describe("plan queries by calendar day", () => {
  beforeEach(() => { queries = []; });

  it("load7Days runs from the church's day to a week later", async () => {
    await new PlanRepo().load7Days("c1", "2027-01-06");
    assert.match(queries[0].sql, /`serviceDate` >= \? and `serviceDate` <= DATE_ADD\(\?, INTERVAL 7 DAY\)/);
    assert.deepEqual(queries[0].parameters, ["c1", "2027-01-06", "2027-01-06"]);
  });

  it("loadSignupPlans starts at the church's day", async () => {
    await new PlanRepo().loadSignupPlans("c1", "2027-01-06");
    assert.match(queries[0].sql, /`p`.`serviceDate` >= \?/);
    assert.ok(queries[0].parameters.includes("2027-01-06"));
    assert.ok(!queries[0].sql.includes("CURDATE"));
  });

  it("loadUpcoming still returns a blockout on its last day and the evening before", async () => {
    await new BlockoutDateRepo().loadUpcoming("c1");
    assert.match(queries[0].sql, /`endDate` >= DATE_SUB\(CURDATE\(\), INTERVAL 1 DAY\)/);
  });
});
