import "reflect-metadata";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import { DummyDriver, Kysely, MysqlAdapter, MysqlIntrospector, MysqlQueryCompiler } from "kysely";

const getDb = mock.fn<(...args: unknown[]) => unknown>();
mock.module("../../db/index.js", { exports: { getDb } });
mock.module("@churchapps/apihelper", { exports: { DateHelper: undefined, UniqueIdHelper: { shortId: () => "gen_id" } } });

const { CuratedEventRepo } = await import("../CuratedEventRepo.js");

function recordingDb() {
  const calls: { method: string; args: unknown[] }[] = [];
  const proxy: Record<string, unknown> = new Proxy(
    {},
    {
      get(_t, prop) {
        if (typeof prop === "symbol" || prop === "then") return undefined;
        if (prop === "execute") return async (): Promise<unknown[]> => [];
        return (...args: unknown[]) => {
          calls.push({ method: prop as string, args });
          return proxy;
        };
      }
    }
  );
  return { proxy, calls };
}

const filtersPublic = (calls: { method: string; args: unknown[] }[]) =>
  calls.some((c) => c.method === "where" && c.args[0] === "e.visibility" && c.args[2] === "public");

describe("CuratedEventRepo.loadForEvents (#1211)", () => {
  it("only returns public events by default (public calendar, ICS feed)", async () => {
    const { proxy, calls } = recordingDb();
    getDb.mock.mockImplementation(() => proxy);
    await new CuratedEventRepo().loadForEvents("CAL1", "c1");
    assert.equal(filtersPublic(calls), true);
  });

  it("includes private events when asked (admin curated calendar)", async () => {
    const { proxy, calls } = recordingDb();
    getDb.mock.mockImplementation(() => proxy);
    await new CuratedEventRepo().loadForEvents("CAL1", "c1", true);
    assert.equal(filtersPublic(calls), false);
  });
});

// The real query text, without a database.
const sqlFor = async (includePrivate?: boolean) => {
  const queries: { sql: string; parameters: readonly unknown[] }[] = [];
  const db = new Kysely<unknown>({
    dialect: { createAdapter: () => new MysqlAdapter(), createDriver: () => new DummyDriver(), createIntrospector: (k) => new MysqlIntrospector(k), createQueryCompiler: () => new MysqlQueryCompiler() },
    log: (e) => { queries.push({ sql: e.query.sql, parameters: e.query.parameters }); }
  });
  getDb.mock.mockImplementation(() => db);
  await new CuratedEventRepo().loadForEvents("CAL1", "c1", includePrivate);
  return queries[0];
};

describe("CuratedEventRepo.loadForEvents and event requests", () => {
  it("leaves requests that are waiting or turned down off the public calendar", async () => {
    const { sql, parameters } = await sqlFor();
    assert.match(sql, /`e`\.`approvalStatus` is null or `e`\.`approvalStatus` not in \(\?, \?\)/);
    assert.deepEqual(parameters.slice(-3), ["public", "pending", "rejected"]);
  });

  it("still shows them to staff", async () => {
    assert.doesNotMatch((await sqlFor(true)).sql, /approvalStatus/);
  });
});

describe("CuratedEventRepo.loadForEvents de-duplicates (#1337)", () => {
  it("returns an event once when it is on the calendar on its own and through its group", async () => {
    const rows = [
      { id: "single", eventId: "e1", curatedGroupId: "g1", realEventId: "e1", title: "Kids Night" },
      { id: "group", eventId: null, curatedGroupId: "g1", realEventId: "e1", title: "Kids Night" },
      { id: "group", eventId: null, curatedGroupId: "g1", realEventId: "e2", title: "Other" }
    ];
    const chain: Record<string, unknown> = new Proxy({}, { get: (_t, p) => (p === "then" ? undefined : p === "execute" ? async () => rows : () => chain) });
    getDb.mock.mockImplementation(() => chain);
    const result = await new CuratedEventRepo().loadForEvents("CAL1", "c1");
    assert.deepEqual(result.map((r) => r.realEventId), ["e1", "e2"]);
    assert.equal(result[0].id, "group");
  });
});
