// GENERATED from the accounting package (for-his-glory/accounting). Do not edit here:
// change it there, run its tests, then `node scripts/sync-to-api.mjs`.
import { Kysely, MysqlDialect } from "kysely";
import { createPool } from "mysql2";
import type { AccountingDatabase } from "./types.js";

export interface DbConfig {
  host: string;
  port?: number;
  database: string;
  user: string;
  password: string;
  connectionLimit?: number;
}

/**
 * The accounting pool. Two settings matter for correctness and must be kept when this
 * moves into B1's KyselyPool:
 * - dateStrings: DATE and DATETIME come back as the exact strings stored. B1's default
 *   turns DATE into a JS Date at local midnight, which can shift a day and would break
 *   the hash chain.
 * - supportBigNumbers: BIGINT cents come back as numbers while they are safe integers.
 * - timezone 'Z': DATETIME(3) postedAt is written and read as UTC.
 */
export function createAccountingDb(config: DbConfig): Kysely<AccountingDatabase> {
  return new Kysely<AccountingDatabase>({
    dialect: new MysqlDialect({
      pool: createPool({
        host: config.host,
        port: config.port ?? 3306,
        database: config.database,
        user: config.user,
        password: config.password,
        connectionLimit: config.connectionLimit ?? 5,
        charset: "utf8mb4",
        dateStrings: true,
        supportBigNumbers: true,
        bigNumberStrings: false,
        timezone: "Z",
      }),
    }),
  });
}
