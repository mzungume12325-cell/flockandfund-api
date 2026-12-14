import { type Kysely, sql } from "kysely";

// Build step 6 in docs/fund-accounting-data-model.md: the Stripe mirror and poster.
//
// - acctStripeAccounts: links a church to its Stripe connected account. Activity created before
//   goLiveAt belongs to the opening balances and is never posted. goLiveAt never moves; the bank
//   account Stripe pays into (payoutBankAccountId) can be set or changed.
// - acctStripeBalanceTxns: a mirror of Stripe's balance transactions on the church's account
//   (origin 'account'), plus the platform's application-fee refunds (origin 'platform', keyed by
//   their fr_ id), which return our fee to the church. Stripe's facts are frozen once recorded;
//   only what a webhook's copy may lack and the sync fills in later (the charge,
//   payment intent, invoice and payout a transaction belongs to, its reporting category and
//   available-on time) can go from empty to a value. The poster's own columns (status,
//   basis, donationId, version, entryId, problem) record what it did.
// - acctPayouts: Stripe payouts. Each paid payout becomes one entry between the Stripe balance
//   and the bank; a payout that fails afterwards is reversed. The amount can be negative (Stripe
//   pulls money from the bank). Stripe's status only moves forward.
//
// Money is BIGINT cents as Stripe reports it: amountCents - feeCents = netCents, and the fee is
// split into Stripe's own fee (stripeFeeCents, which includes any tax on it) and our platform fee
// (applicationFeeCents).

export async function up(db: Kysely<any>): Promise<void> {
  await sql`
    CREATE TABLE acctStripeAccounts (
      id char(11) NOT NULL PRIMARY KEY,
      churchId char(11) NOT NULL,
      stripeAccountId varchar(255) NOT NULL,
      goLiveAt datetime(3) NOT NULL,
      payoutBankAccountId char(11) NULL,
      createdBy varchar(100) NOT NULL,
      createdAt datetime(3) NOT NULL,
      UNIQUE KEY uq_acctStripeAccounts_church (churchId),
      UNIQUE KEY uq_acctStripeAccounts_stripe (stripeAccountId),
      CONSTRAINT fk_acctStripeAccounts_bank FOREIGN KEY (payoutBankAccountId) REFERENCES acctBankAccounts (id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin`.execute(db);

  await sql`
    CREATE TABLE acctStripeBalanceTxns (
      id char(11) NOT NULL PRIMARY KEY,
      churchId char(11) NOT NULL,
      origin enum('account','platform') NOT NULL,
      stripeTxnId varchar(255) NOT NULL,
      type varchar(40) NOT NULL,
      sourceId varchar(255) NULL,
      chargeId varchar(255) NULL,
      paymentIntentId varchar(255) NULL,
      invoiceId varchar(255) NULL,
      payoutId varchar(255) NULL,
      reportingCategory varchar(40) NULL,
      currency char(3) NOT NULL,
      amountCents bigint NOT NULL,
      feeCents bigint NOT NULL,
      stripeFeeCents bigint NOT NULL,
      applicationFeeCents bigint NOT NULL,
      netCents bigint NOT NULL,
      createdAt datetime(3) NOT NULL,
      availableOn datetime(3) NULL,
      status enum('waiting','posted','nothing','before_go_live','payout') NOT NULL,
      basis enum('gift','unassigned','other') NULL,
      donationId char(11) NULL,
      version int NOT NULL DEFAULT 0,
      entryId char(11) NULL,
      problem varchar(500) NULL,
      ingestedAt datetime(3) NOT NULL,
      updatedAt datetime(3) NOT NULL,
      UNIQUE KEY uq_acctStripeBalanceTxns_stripe (stripeTxnId),
      KEY idx_acctStripeBalanceTxns_status (churchId, status),
      KEY idx_acctStripeBalanceTxns_charge (churchId, chargeId),
      KEY idx_acctStripeBalanceTxns_payout (churchId, payoutId),
      KEY idx_acctStripeBalanceTxns_source (churchId, sourceId),
      CONSTRAINT fk_acctStripeBalanceTxns_entry FOREIGN KEY (entryId) REFERENCES acctJournalEntries (id),
      CONSTRAINT chk_acctStripeBalanceTxns_net CHECK (netCents = amountCents - feeCents),
      CONSTRAINT chk_acctStripeBalanceTxns_fee CHECK (feeCents = stripeFeeCents + applicationFeeCents)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin`.execute(db);

  await sql`
    CREATE TABLE acctPayouts (
      id char(11) NOT NULL PRIMARY KEY,
      churchId char(11) NOT NULL,
      stripePayoutId varchar(255) NOT NULL,
      currency char(3) NOT NULL,
      amountCents bigint NOT NULL,
      createdAt datetime(3) NOT NULL,
      arrivalDate date NULL,
      status varchar(20) NOT NULL,
      method enum('automatic','manual') NOT NULL,
      balanceTxnId varchar(255) NULL,
      failureTxnId varchar(255) NULL,
      bankAccountId char(11) NULL,
      entryId char(11) NULL,
      reversalEntryId char(11) NULL,
      postStatus enum('waiting','posted','nothing','before_go_live','reversed') NOT NULL,
      problem varchar(500) NULL,
      ingestedAt datetime(3) NOT NULL,
      updatedAt datetime(3) NOT NULL,
      UNIQUE KEY uq_acctPayouts_stripe (stripePayoutId),
      KEY idx_acctPayouts_church (churchId, postStatus),
      CONSTRAINT fk_acctPayouts_bank FOREIGN KEY (bankAccountId) REFERENCES acctBankAccounts (id),
      CONSTRAINT fk_acctPayouts_entry FOREIGN KEY (entryId) REFERENCES acctJournalEntries (id),
      CONSTRAINT fk_acctPayouts_reversal FOREIGN KEY (reversalEntryId) REFERENCES acctJournalEntries (id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin`.execute(db);

  const raw = (q: string) => sql.raw(q).execute(db);
  const bankCheck = `
      IF NEW.payoutBankAccountId IS NOT NULL AND NOT EXISTS (SELECT 1 FROM acctBankAccounts b WHERE b.id = NEW.payoutBankAccountId AND b.churchId = NEW.churchId) THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'acctStripeAccounts: the payout bank account belongs to another church';
      END IF;`;
  await raw(`
    CREATE TRIGGER trg_acctStripeAccounts_insert BEFORE INSERT ON acctStripeAccounts FOR EACH ROW
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM acctSettings s WHERE s.churchId = NEW.churchId) THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'acctStripeAccounts: the church has no accounting set up';
      END IF;${bankCheck}
    END`);
  await raw(`
    CREATE TRIGGER trg_acctStripeAccounts_update BEFORE UPDATE ON acctStripeAccounts FOR EACH ROW
    BEGIN
      IF ${["id", "churchId", "stripeAccountId", "goLiveAt", "createdBy", "createdAt"].map((c) => `NOT (NEW.${c} <=> OLD.${c})`).join(" OR ")} THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'acctStripeAccounts: only the payout bank account can change';
      END IF;${bankCheck}
    END`);

  // A mirror row and a payout point only at their own church's entries.
  const entryCheck = (table: string, col: string) => `
      IF NEW.${col} IS NOT NULL AND NOT EXISTS (SELECT 1 FROM acctJournalEntries e WHERE e.id = NEW.${col} AND e.churchId = NEW.churchId) THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = '${table}: the entry belongs to another church';
      END IF;`;
  for (const table of ["acctStripeBalanceTxns", "acctPayouts"]) {
    await raw(`
      CREATE TRIGGER trg_${table}_insert BEFORE INSERT ON ${table} FOR EACH ROW
      BEGIN
        IF NOT EXISTS (SELECT 1 FROM acctStripeAccounts a WHERE a.churchId = NEW.churchId) THEN
          SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = '${table}: the church has no Stripe account linked';
        END IF;${entryCheck(table, "entryId")}
      END`);
  }

  // Stripe's facts never change; ids Stripe fills in later may only go from empty to a value.
  const frozenTxn = ["id", "churchId", "origin", "stripeTxnId", "type", "sourceId", "currency", "amountCents", "feeCents",
    "stripeFeeCents", "applicationFeeCents", "netCents", "createdAt", "ingestedAt"];
  const fillOnce = ["chargeId", "paymentIntentId", "invoiceId", "payoutId", "reportingCategory", "availableOn"];
  await raw(`
    CREATE TRIGGER trg_acctStripeBalanceTxns_update BEFORE UPDATE ON acctStripeBalanceTxns FOR EACH ROW
    BEGIN
      IF ${frozenTxn.map((c) => `NOT (NEW.${c} <=> OLD.${c})`).join(" OR ")} THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'acctStripeBalanceTxns: what Stripe reported never changes';
      END IF;
      IF ${fillOnce.map((c) => `(OLD.${c} IS NOT NULL AND NOT (NEW.${c} <=> OLD.${c}))`).join(" OR ")} THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'acctStripeBalanceTxns: a linked Stripe id can be filled in once, never changed';
      END IF;
      IF NEW.version < OLD.version THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'acctStripeBalanceTxns.version only goes up';
      END IF;${entryCheck("acctStripeBalanceTxns", "entryId")}
    END`);

  const frozenPayout = ["id", "churchId", "stripePayoutId", "currency", "amountCents", "createdAt", "method", "ingestedAt"];
  await raw(`
    CREATE TRIGGER trg_acctPayouts_update BEFORE UPDATE ON acctPayouts FOR EACH ROW
    BEGIN
      IF ${frozenPayout.map((c) => `NOT (NEW.${c} <=> OLD.${c})`).join(" OR ")} THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'acctPayouts: what Stripe reported never changes';
      END IF;
      IF ${["entryId", "reversalEntryId", "balanceTxnId", "failureTxnId"].map((c) => `(OLD.${c} IS NOT NULL AND NOT (NEW.${c} <=> OLD.${c}))`).join(" OR ")} THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'acctPayouts: an entry or Stripe id is set once, never changed';
      END IF;
      IF NEW.reversalEntryId IS NOT NULL AND NOT EXISTS (SELECT 1 FROM acctJournalEntries e WHERE e.id = NEW.reversalEntryId AND e.churchId = NEW.churchId AND e.reversesEntryId = NEW.entryId) THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'acctPayouts: the reversal must reverse the payout entry';
      END IF;${entryCheck("acctPayouts", "entryId")}
    END`);

  for (const table of ["acctStripeAccounts", "acctStripeBalanceTxns", "acctPayouts"]) {
    await raw(`CREATE TRIGGER trg_${table}_no_delete BEFORE DELETE ON ${table} FOR EACH ROW
      SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = '${table} is append-only'`);
  }
}

export async function down(db: Kysely<any>): Promise<void> {
  for (const t of ["acctPayouts", "acctStripeBalanceTxns", "acctStripeAccounts"]) {
    await sql.raw(`DROP TABLE IF EXISTS ${t}`).execute(db);
  }
}
