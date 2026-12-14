import { type Kysely, sql } from "kysely";

// The daily sync now also asks Stripe for the church's actual balance (available + pending) and
// keeps it beside what the transactions it has read add up to (the opening Stripe balance plus
// every balance transaction since go-live). The two must agree to the cent: a difference means
// a transaction never reached us, which comparing the books with our own copy could not show.
// Like the rest of acctStripeSync this is working state, not the books.

export async function up(db: Kysely<any>): Promise<void> {
  await sql`ALTER TABLE acctStripeSync
    ADD COLUMN stripeBalanceCents bigint NULL,
    ADD COLUMN mirrorBalanceCents bigint NULL,
    ADD COLUMN stripeBalanceAt datetime(3) NULL`.execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`ALTER TABLE acctStripeSync DROP COLUMN stripeBalanceCents, DROP COLUMN mirrorBalanceCents, DROP COLUMN stripeBalanceAt`.execute(db);
}
