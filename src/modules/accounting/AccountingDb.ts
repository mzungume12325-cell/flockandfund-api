import { Kysely } from "kysely";
import { Environment } from "../../shared/helpers/Environment.js";
import { createAccountingDb } from "./core/db/connect.js";
import type { AccountingDatabase } from "./core/db/types.js";

// The accounting module keeps its own connection pools instead of using KyselyPool: the ledger's
// hash chain needs DATE and DATETIME columns back as the exact strings stored (dateStrings), and
// B1's pool turns them into JS Dates. The giving database is read through the same kind of pool,
// so a gift's date can't shift by a day on the way into the books.

/** Loose schema for the few B1 tables accounting reads. */
export type B1Database = Record<string, Record<string, unknown>>;

const pools = new Map<string, Kysely<unknown>>();

function pool<T>(moduleName: string): Kysely<T> | null {
  const existing = pools.get(moduleName);
  if (existing) return existing as Kysely<T>;
  const config = Environment.getAllDatabaseConfigs().get(moduleName);
  if (!config) return null;
  const db = createAccountingDb({
    host: config.host,
    port: config.port,
    database: config.database,
    user: config.user,
    password: config.password,
    connectionLimit: Number(process.env.CONNECTION_POOL_SIZE) || 5
  });
  pools.set(moduleName, db as Kysely<unknown>);
  return db as unknown as Kysely<T>;
}

/** The ledger database, or null when this server has no ACCOUNTING_CONNECTION_STRING. */
export const accountingDb = (): Kysely<AccountingDatabase> | null => pool<AccountingDatabase>("accounting");
/** B1's giving database, read-only use. */
export const givingDb = (): Kysely<B1Database> | null => pool<B1Database>("giving");
/** B1's membership database, read-only use (donor names on the deposit screen). */
export const membershipDb = (): Kysely<B1Database> | null => pool<B1Database>("membership");

/** Tests hand in their own throwaway databases. */
export function setAccountingPoolsForTests(dbs: { accounting?: Kysely<unknown>; giving?: Kysely<unknown>; membership?: Kysely<unknown> }) {
  pools.clear();
  for (const [name, db] of Object.entries(dbs)) if (db) pools.set(name, db);
}

export async function closeAccountingPools() {
  for (const db of pools.values()) await db.destroy();
  pools.clear();
}
