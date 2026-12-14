import { type Kysely, sql } from "kysely";

// The Stripe sync's own bookkeeping (src/stripe/stripeSync.ts), after build step 6.
//
// acctStripeSync holds, per church, how far the daily sync has read Stripe without an error
// (syncedThrough), so the next one starts from there (with an overlap) instead of from go-live,
// and a gap left by a failed sync is read again. Month close warns while syncedThrough is before
// the end of the month being closed. This is the sync's working state, not the books: it can be
// updated, and nothing in the ledger depends on it.

export async function up(db: Kysely<any>): Promise<void> {
  await sql`
    CREATE TABLE acctStripeSync (
      churchId char(11) NOT NULL PRIMARY KEY,
      stripeAccountId varchar(255) NOT NULL,
      syncedThrough datetime(3) NULL,
      lastRunAt datetime(3) NOT NULL,
      lastOkAt datetime(3) NULL,
      lastError varchar(1000) NULL,
      CONSTRAINT fk_acctStripeSync_account FOREIGN KEY (stripeAccountId) REFERENCES acctStripeAccounts (stripeAccountId)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin`.execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`DROP TABLE acctStripeSync`.execute(db);
}
