import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { type Kysely, type Migration, Migrator, sql } from "kysely";
import { createAccountingDb } from "../core/db/connect.js";
import type { AccountingDatabase } from "../core/db/types.js";
import type { B1Database } from "../AccountingDb.js";

// These tests run against the local MySQL (docs/run-b1-locally.md in the for-his-glory repo):
// a throwaway ledger database built by the real migrations, and a throwaway copy of the few B1
// tables accounting reads. Set ACCT_TEST_* to point somewhere else.
const conn = {
  host: process.env.ACCT_TEST_HOST ?? "127.0.0.1",
  port: Number(process.env.ACCT_TEST_PORT ?? 3306),
  user: process.env.ACCT_TEST_ROOT_USER ?? "root",
  password: process.env.ACCT_TEST_ROOT_PASSWORD ?? "password"
};

export interface TestDbs {
  accounting: Kysely<AccountingDatabase>;
  b1: Kysely<B1Database>;
  close(): Promise<void>;
}

export async function mysqlReachable(): Promise<boolean> {
  const server = createAccountingDb({ ...conn, database: "mysql" });
  try { await sql`SELECT 1`.execute(server); return true; } catch { return false; } finally { await server.destroy(); }
}

export async function createTestDbs(): Promise<TestDbs> {
  const suffix = randomBytes(4).toString("hex");
  const acctName = `fhg_api_acct_${suffix}`;
  const b1Name = `fhg_api_b1_${suffix}`;
  const server = createAccountingDb({ ...conn, database: "mysql" });
  await sql.raw(`CREATE DATABASE \`${acctName}\` CHARACTER SET utf8mb4`).execute(server);
  await sql.raw(`CREATE DATABASE \`${b1Name}\` CHARACTER SET utf8mb4`).execute(server);

  const accounting = createAccountingDb({ ...conn, database: acctName, connectionLimit: 10 });
  const folder = path.resolve(import.meta.dirname, "../../../../tools/migrations/accounting");
  const migrator = new Migrator({
    db: accounting,
    provider: {
      async getMigrations() {
        const out: Record<string, Migration> = {};
        for (const f of fs.readdirSync(folder).sort()) if (f.endsWith(".ts")) out[f.replace(/\.ts$/, "")] = await import(pathToFileURL(path.join(folder, f)).href);
        return out;
      }
    }
  });
  const { error } = await migrator.migrateToLatest();
  if (error) throw error;

  // B1's tables, only the columns accounting reads.
  const b1 = createAccountingDb({ ...conn, database: b1Name }) as unknown as Kysely<B1Database>;
  await sql`CREATE TABLE funds (id char(11) PRIMARY KEY, churchId char(11), name varchar(50), removed bit(1) DEFAULT 0)`.execute(b1);
  await sql`CREATE TABLE donationBatches (id char(11) PRIMARY KEY, churchId char(11), name varchar(50), batchDate datetime)`.execute(b1);
  await sql`CREATE TABLE donations (id char(11) PRIMARY KEY, churchId char(11), batchId char(11), personId char(11), donationDate datetime, amount double,
    currency varchar(10), method varchar(50), methodDetails varchar(255), notes text, entryTime datetime, status varchar(20), transactionId varchar(255))`.execute(b1);
  await sql`CREATE TABLE fundDonations (id char(11) PRIMARY KEY, churchId char(11), donationId char(11), fundId char(11), amount double)`.execute(b1);
  await sql`CREATE TABLE people (id char(11) PRIMARY KEY, churchId char(11), displayName varchar(100))`.execute(b1);

  return {
    accounting,
    b1,
    async close() {
      await accounting.destroy();
      await b1.destroy();
      await sql.raw(`DROP DATABASE \`${acctName}\``).execute(server);
      await sql.raw(`DROP DATABASE \`${b1Name}\``).execute(server);
      await server.destroy();
    }
  };
}

let n = 0;
export const id = (prefix: string) => `${prefix}${String(++n).padStart(4, "0")}${randomBytes(4).toString("hex")}`.slice(0, 11);

/** A cash or check gift as B1Admin saves it: one donation row and its fund splits. */
export async function addGift(b1: Kysely<B1Database>, g: { churchId: string; batchId?: string; personId?: string; date: string; method?: string; details?: string; splits: { fundId: string; amount: number }[] }) {
  const donationId = id("DON");
  const amount = g.splits.reduce((a, s) => a + s.amount, 0);
  await b1.insertInto("donations").values({
    id: donationId,
    churchId: g.churchId,
    batchId: g.batchId ?? null,
    personId: g.personId ?? null,
    donationDate: `${g.date} 00:00:00`,
    amount,
    currency: null,
    method: g.method ?? "Cash",
    methodDetails: g.details ?? null,
    entryTime: new Date().toISOString().slice(0, 19).replace("T", " "),
    status: "complete",
    transactionId: null
  }).execute();
  for (const s of g.splits) await b1.insertInto("fundDonations").values({ id: id("FD"), churchId: g.churchId, donationId, fundId: s.fundId, amount: s.amount }).execute();
  return donationId;
}
