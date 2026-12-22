import assert from "node:assert/strict";
import { describe, it } from "node:test";
import fs from "fs";
import path from "path";

// week(date, 0) is 0 before a year's first Sunday and STR_TO_DATE('%V') answers NULL for it, so gifts and visits
// from January 1 on landed under a blank week. Each week is named by the Sunday on or before the date instead.
const root = process.cwd();
const reports = fs.readdirSync(path.join(root, "reports")).filter((f) => f.endsWith(".json"));
const sqlOf = (file: string): string => JSON.parse(fs.readFileSync(path.join(root, "reports", file), "utf8")).queries.map((q: { sqlLines: string[] }) => q.sqlLines.join("\n")).join("\n");
const weekly = { "attendanceTrend.json": "v.visitDate", "headcountTrend.json": "h.headcountDate", "donationSummary.json": "d.donationDate", "donationDashboardWeekly.json": "d.donationDate" };
const sunday = (column: string) => `DATE_SUB(DATE(${column}), INTERVAL DAYOFWEEK(${column})-1 DAY)`;

describe("weekly reports", () => {
  for (const file of reports) {
    it(`${file} never builds a week from its number`, () => assert.doesNotMatch(sqlOf(file), /STR_TO_DATE|\bweek\(/i));
  }

  for (const [file, column] of Object.entries(weekly)) {
    it(`${file} selects, groups and orders by the week's Sunday`, () => {
      const sql = sqlOf(file);
      for (const part of [`SELECT ${sunday(column)} AS week`, `GROUP BY ${sunday(column)}`, `ORDER BY ${sunday(column)}`]) assert.ok(sql.includes(part), part);
      assert.doesNotMatch(sql, /\byear\(/i);
    });
  }

  it("the giving summary query does the same", () => {
    const source = fs.readFileSync(path.join(root, "src/modules/giving/repositories/DonationRepo.ts"), "utf8");
    const summary = source.slice(source.indexOf("async loadSummary("), source.indexOf("async loadPersonBasedSummary("));
    assert.equal(summary.split(sunday("d.donationDate")).length - 1, 3);
    assert.doesNotMatch(summary, /STR_TO_DATE|\bweek\(/i);
  });
});
