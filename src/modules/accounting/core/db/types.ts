// GENERATED from the accounting package (for-his-glory/accounting). Do not edit here:
// change it there, run its tests, then `node scripts/sync-to-api.mjs`.
import type { ColumnType, Generated } from "kysely";
// Table shapes for the accounting database. See docs/fund-accounting-data-model.md.
// Money is always whole cents. Dates are 'YYYY-MM-DD' strings in the church's time zone;
// the connection must use dateStrings (see connect.ts) so DATE values never shift.

export type AccountType = "asset" | "liability" | "net_assets" | "income" | "expense";
export type Restriction = "without_donor" | "with_donor";

export type SystemRole =
  | "stripe_balance"
  | "undeposited_funds"
  | "contributions_default"
  | "inkind_contributions"
  | "donor_covered_fees_income"
  | "processing_fees_expense"
  | "platform_fees_expense"
  | "dispute_fees_expense"
  | "gifts_needing_attention"
  | "stripe_unassigned"
  | "opening_balance_equity"
  | "fund_transfers"
  | "restriction_releases"
  | "net_assets";

export type SourceType =
  | "gift"
  | "stripe_txn"
  | "payout"
  | "deposit"
  | "deposit_adjust"
  | "money_out"
  | "transfer"
  | "release"
  | "bank_line"
  | "opening_balance"
  | "manual"
  | "import"
  | "reversal";

export interface AcctSettingsTable {
  churchId: string;
  currency: string;
  timeZone: string;
  fiscalYearStartMonth: number;
  generalFundId: string | null;
  lockedThroughDate: string | null;
  cutoverDate: string | null;
}

export interface AcctPaymentMethodAccountsTable {
  churchId: string;
  methodKey: string;
  accountId: string;
}

export type CutoverKind = "outstanding_check" | "deposit_in_transit" | "undeposited" | "stripe_balance";

export interface AcctCutoverItemsTable {
  id: string;
  churchId: string;
  entryId: string;
  kind: CutoverKind;
  accountId: string;
  fundId: string | null;
  itemDate: string;
  amountCents: number;
  payeeOrMemo: string | null;
  checkNumber: string | null;
}

export interface AcctAccountsTable {
  id: string;
  churchId: string;
  code: string;
  name: string;
  type: AccountType;
  systemRole: SystemRole | null;
  active: number;
  sort: number;
}

export interface AcctFundsTable {
  id: string;
  churchId: string;
  givingFundId: string | null;
  name: string;
  restriction: Restriction;
  restrictionNote: string | null;
  releaseDate: string | null;
  boardDesignated: number;
  active: number;
}

export interface AcctJournalEntriesTable {
  id: string;
  churchId: string;
  entryNumber: number;
  entryDate: string;
  memo: string | null;
  sourceType: SourceType;
  sourceId: string | null;
  sourceVersion: number | null;
  idempotencyKey: string;
  reversesEntryId: string | null;
  postedAt: string;
  postedBy: string;
  prevHash: string;
  hash: string;
}

export interface AcctJournalLinesTable {
  id: string;
  churchId: string;
  entryId: string;
  lineNo: number;
  accountId: string;
  fundId: string;
  amountCents: number;
  memo: string | null;
  donationId: string | null;
  payeeId: string | null;
}

export interface AcctCountersTable {
  churchId: string;
  name: string;
  value: number;
}

export interface AcctPeriodClosesTable {
  id: string;
  churchId: string;
  action: "close" | "reopen";
  throughDate: string | null;
  previousThroughDate: string | null;
  afterEntryNumber: number | null;
  reason: string | null;
  doneBy: string;
  doneAt: string;
}

export interface AcctPostingQueueTable {
  churchId: string;
  donationId: string;
  queuedAt: string;
  notBefore: string;
  attempts: number;
  lastError: string | null;
}

export interface AcctPostedSourcesTable {
  churchId: string;
  sourceType: string;
  sourceId: string;
  version: number;
  /** Fingerprint of B1's facts about the gift when it last posted. */
  lastPostedHash: string | null;
  /** Fingerprint of the lines last posted. */
  lastLinesHash: string | null;
  lastEntryId: string | null;
  /** When the poster last took this gift off the books (for the removal limit). */
  removedAt: string | null;
  /** Why the gift went to Gifts needing attention (or didn't post); null when it posted cleanly. */
  problem: string | null;
  updatedAt: string;
}

export interface AcctAlertsTable {
  id: string;
  churchId: string;
  kind: string;
  message: string;
  createdAt: string;
  resolvedAt: string | null;
  resolvedBy: string | null;
}

export interface AcctAnchorSendsTable {
  id: string;
  churchId: string;
  entryNumber: number;
  hash: string;
  sentAt: string;
  sentTo: string;
}

export interface AcctPayeesTable {
  id: string;
  churchId: string;
  name: string;
  email: string | null;
  address: string | null;
  is1099: number;
  notes: string | null;
  active: number;
}

export type MoneyOutMethod = "check" | "card" | "ach" | "cash" | "other";

export interface AcctMoneyOutTable {
  id: string;
  churchId: string;
  paidOn: string;
  payeeId: string | null;
  paidFromAccountId: string;
  method: MoneyOutMethod;
  checkNumber: string | null;
  memo: string | null;
  totalCents: number;
  entryId: string;
  createdBy: string;
  createdAt: string;
  voidEntryId: string | null;
  voidReason: string | null;
}

export interface AcctMoneyOutLinesTable {
  id: string;
  churchId: string;
  moneyOutId: string;
  lineNo: number;
  accountId: string;
  fundId: string;
  amountCents: number;
  memo: string | null;
}

export interface AcctDepositsTable {
  id: string;
  churchId: string;
  depositedOn: string;
  bankAccountId: string;
  memo: string | null;
  totalCents: number;
  entryId: string;
  createdBy: string;
  createdAt: string;
  voidEntryId: string | null;
  voidReason: string | null;
}

export interface AcctDepositItemsTable {
  id: string;
  churchId: string;
  depositId: string;
  kind: "gifts" | "other" | "cutover";
  donationBatchId: string | null;
  accountId: string;
  fundId: string;
  amountCents: number;
  memo: string | null;
}

export interface AcctDepositedGiftsTable {
  id: string;
  churchId: string;
  depositId: string;
  donationId: string;
  activeDonationId: string | null;
}

/** An opening undeposited cutover item taken to the bank; activeCutoverItemId is NULL once its deposit is voided. */
export interface AcctDepositedCutoverItemsTable {
  id: string;
  churchId: string;
  depositId: string;
  cutoverItemId: string;
  activeCutoverItemId: string | null;
}

export interface AcctTransfersTable {
  id: string;
  churchId: string;
  movedOn: string;
  fromAccountId: string;
  fromFundId: string;
  toAccountId: string;
  toFundId: string;
  amountCents: number;
  reason: string;
  entryId: string;
  createdBy: string;
  createdAt: string;
  voidEntryId: string | null;
  voidReason: string | null;
}

export interface AcctReleasesTable {
  id: string;
  churchId: string;
  releasedOn: string;
  fundId: string;
  kind: "purpose_met" | "time_passed";
  amountCents: number;
  reason: string;
  entryId: string;
  createdBy: string;
  createdAt: string;
  voidEntryId: string | null;
  voidReason: string | null;
}

export interface AcctBudgetLinesTable {
  id: string;
  churchId: string;
  fiscalYear: number;
  accountId: string;
  fundId: string | null;
  /** Generated: COALESCE(fundId, ''). Never written. */
  fundKey: Generated<string>;
  month: number;
  amountCents: number;
  updatedBy: string;
  updatedAt: string;
}

export interface AcctBankAccountsTable {
  id: string;
  churchId: string;
  accountId: string;
  name: string;
  last4: string | null;
  active: number;
}

export interface AcctBankImportsTable {
  id: string;
  churchId: string;
  bankAccountId: string;
  fileName: string;
  fileHash: string;
  rowCount: number;
  addedCount: number;
  importedBy: string;
  importedAt: string;
}

export interface AcctBankTxnsTable {
  id: string;
  churchId: string;
  bankAccountId: string;
  importId: string;
  txnDate: string;
  /** Debit-positive on the ledger account: money into checking is positive, a card charge negative. */
  amountCents: number;
  description: string;
  checkNumber: string | null;
  externalId: string;
  ignoredReason: string | null;
  ignoredBy: string | null;
}

export interface AcctBankMatchesTable {
  id: string;
  churchId: string;
  bankTxnId: string;
  accountId: string;
  entryId: string | null;
  cutoverItemId: string | null;
  itemKey: Generated<string>;
  amountCents: number;
  matchedBy: string;
  matchedAt: string;
}

export interface AcctReconciliationsTable {
  id: string;
  churchId: string;
  bankAccountId: string;
  accountId: string;
  statementEndDate: string;
  /** Debit-positive, like the ledger. */
  statementEndCents: number;
  startingCents: number;
  status: "in_progress" | "done";
  openKey: Generated<string | null>;
  createdBy: string;
  createdAt: string;
  completedBy: string | null;
  completedAt: string | null;
}

export interface AcctClearedItemsTable {
  id: string;
  churchId: string;
  reconciliationId: string;
  accountId: string;
  entryId: string | null;
  cutoverItemId: string | null;
  itemKey: Generated<string>;
  amountCents: number;
}

export interface AcctStripeAccountsTable {
  id: string;
  churchId: string;
  stripeAccountId: string;
  /** UTC, DATETIME(3) text. Stripe activity created before this belongs to the opening balances. */
  goLiveAt: string;
  payoutBankAccountId: string | null;
  createdBy: string;
  createdAt: string;
}

/** The Stripe sync's working state per church (not the books). Times are UTC DATETIME(3) text. */
export interface AcctStripeSyncTable {
  churchId: string;
  stripeAccountId: string;
  /** The daily sync has read everything Stripe created before this, without an error. */
  syncedThrough: string | null;
  lastRunAt: string;
  lastOkAt: string | null;
  lastError: string | null;
  /** Stripe's own balance (available + pending) at the last clean daily sync that could read it steadily. */
  stripeBalanceCents: number | string | null;
  /** What the transactions read from Stripe added up to at that moment (opening balance + every net since go-live). */
  mirrorBalanceCents: number | string | null;
  stripeBalanceAt: string | null;
}

export type StripeTxnStatus = "waiting" | "posted" | "nothing" | "before_go_live" | "payout";

export interface AcctStripeBalanceTxnsTable {
  id: string;
  churchId: string;
  /** 'account': a balance transaction on the church's account; 'platform': an application-fee refund from the platform (keyed by its fr_ id). */
  origin: "account" | "platform";
  stripeTxnId: string;
  type: string;
  sourceId: string | null;
  chargeId: string | null;
  paymentIntentId: string | null;
  invoiceId: string | null;
  payoutId: string | null;
  reportingCategory: string | null;
  currency: string;
  amountCents: number;
  feeCents: number;
  stripeFeeCents: number;
  applicationFeeCents: number;
  netCents: number;
  /** UTC, DATETIME(3) text. */
  createdAt: string;
  availableOn: string | null;
  status: StripeTxnStatus;
  /** What the posted entry rests on: the B1 gift, Unassigned Stripe activity that may still find its gift, or other activity. */
  basis: "gift" | "unassigned" | "other" | null;
  donationId: string | null;
  version: number;
  entryId: string | null;
  problem: string | null;
  ingestedAt: string;
  updatedAt: string;
}

export type PayoutPostStatus = "waiting" | "posted" | "nothing" | "before_go_live" | "reversed";

export interface AcctPayoutsTable {
  id: string;
  churchId: string;
  stripePayoutId: string;
  currency: string;
  /** Negative when Stripe pulls money from the bank. */
  amountCents: number;
  createdAt: string;
  arrivalDate: string | null;
  /** Stripe's status: pending, in_transit, paid, failed, canceled. */
  status: string;
  method: "automatic" | "manual";
  balanceTxnId: string | null;
  failureTxnId: string | null;
  bankAccountId: string | null;
  entryId: string | null;
  reversalEntryId: string | null;
  postStatus: PayoutPostStatus;
  problem: string | null;
  ingestedAt: string;
  updatedAt: string;
}

export type SmartKind = "sort" | "match" | "recurring" | "flag" | "month_end" | "board_report" | "photo_deposit" | "photo_bill";
export type SmartSource = "last_time" | "ai" | "rule";
export type SmartOutcome = "accepted" | "changed" | "dismissed";

/** What the Smart plan prepared and why. Append-only. JSON goes in as text and comes back parsed. */
export interface AcctSmartSuggestionsTable {
  id: string;
  churchId: string;
  kind: SmartKind;
  source: SmartSource;
  /** What the suggestion is about, e.g. sort:<bankTxnId>; the same key finds an earlier answer. */
  subjectKey: string;
  suggestion: ColumnType<unknown, string, never>;
  /** 0 to 100. */
  confidence: number;
  reason: string;
  model: string | null;
  promptVersion: string | null;
  createdBy: string;
  createdAt: string;
}

/** What the treasurer did with a suggestion: one outcome each, never changed. */
export interface AcctSmartOutcomesTable {
  id: string;
  churchId: string;
  suggestionId: string;
  outcome: SmartOutcome;
  changedTo: ColumnType<unknown, string | null, never>;
  entryId: string | null;
  decidedBy: string;
  decidedAt: string;
}

/** One row per request sent to the model, for the daily limit and the cost. No prompt or answer text. */
export interface AcctSmartRequestsTable {
  id: string;
  churchId: string;
  day: string;
  purpose: string;
  model: string;
  promptVersion: string;
  inputTokens: number;
  outputTokens: number;
  examplesSent: number;
  ok: number;
  at: string;
}

export interface AccountingDatabase {
  acctSettings: AcctSettingsTable;
  acctAccounts: AcctAccountsTable;
  acctFunds: AcctFundsTable;
  acctJournalEntries: AcctJournalEntriesTable;
  acctJournalLines: AcctJournalLinesTable;
  acctCounters: AcctCountersTable;
  acctPeriodCloses: AcctPeriodClosesTable;
  acctPaymentMethodAccounts: AcctPaymentMethodAccountsTable;
  acctCutoverItems: AcctCutoverItemsTable;
  acctPostingQueue: AcctPostingQueueTable;
  acctPostedSources: AcctPostedSourcesTable;
  acctAlerts: AcctAlertsTable;
  acctAnchorSends: AcctAnchorSendsTable;
  acctPayees: AcctPayeesTable;
  acctMoneyOut: AcctMoneyOutTable;
  acctMoneyOutLines: AcctMoneyOutLinesTable;
  acctDeposits: AcctDepositsTable;
  acctDepositItems: AcctDepositItemsTable;
  acctDepositedGifts: AcctDepositedGiftsTable;
  acctDepositedCutoverItems: AcctDepositedCutoverItemsTable;
  acctTransfers: AcctTransfersTable;
  acctReleases: AcctReleasesTable;
  acctBudgetLines: AcctBudgetLinesTable;
  acctBankAccounts: AcctBankAccountsTable;
  acctBankImports: AcctBankImportsTable;
  acctBankTxns: AcctBankTxnsTable;
  acctBankMatches: AcctBankMatchesTable;
  acctReconciliations: AcctReconciliationsTable;
  acctClearedItems: AcctClearedItemsTable;
  acctStripeAccounts: AcctStripeAccountsTable;
  acctStripeBalanceTxns: AcctStripeBalanceTxnsTable;
  acctPayouts: AcctPayoutsTable;
  acctStripeSync: AcctStripeSyncTable;
  acctSmartSuggestions: AcctSmartSuggestionsTable;
  acctSmartOutcomes: AcctSmartOutcomesTable;
  acctSmartRequests: AcctSmartRequestsTable;
}
