import express from "express";
import { AuthenticatedUser } from "@churchapps/apihelper";
import { Permissions } from "../../shared/helpers/Permissions.js";
import { accountingDb, givingDb, membershipDb } from "./AccountingDb.js";
import { LedgerError } from "./core/errors.js";
import * as svc from "./AccountingService.js";
import type { Ctx } from "./AccountingService.js";
import { stripeStatus, syncStripeNow } from "./AccountingStripe.js";
import * as books from "./BooksImport.js";
import * as smart from "./SmartPhoto.js";
import * as keeper from "./SmartBookkeeper.js";

/**
 * The accounting routes, all under /accounting. One table instead of B1's controller classes, so
 * the three rules that matter sit in one place and can't be forgotten on a new route:
 *   1. the caller must be logged in (B1's own token check, API keys included);
 *   2. the church comes from that token and nowhere else;
 *   3. every route names the permission it needs.
 *
 * Permissions (GivingApi / Accounting): View reads the books, Edit records money, Close closes
 * and reopens months and voids records. Edit and Close include View.
 */
export type Need = "view" | "edit" | "close";

interface Req { params: Record<string, string>; query: Record<string, unknown>; body: Record<string, unknown> }
type Handler = (ctx: Ctx, req: Req) => Promise<unknown>;
type Route = [method: "get" | "post", path: string, need: Need, handler: Handler];

const q = (req: Req, name: string) => (typeof req.query[name] === "string" ? (req.query[name] as string) : "");

export const ROUTES: Route[] = [
  ["get", "/status", "view", (c) => svc.status(c)],
  ["get", "/setup/giving-funds", "view", (c) => svc.givingFunds(c)],
  ["post", "/setup", "close", (c, r) => svc.setup(c, r.body as svc.SetupInput)],
  ["post", "/start", "close", (c, r) => svc.start(c, r.body)],
  ["get", "/chart", "view", (c) => svc.chart(c)],
  ["post", "/funds", "edit", (c, r) => svc.addFund(c, r.body)],
  ["post", "/funds/:id", "edit", (c, r) => svc.editFund(c, r.params.id, r.body)],
  ["post", "/accounts", "edit", (c, r) => svc.addAccount(c, r.body)],
  ["post", "/accounts/:id", "edit", (c, r) => svc.editAccount(c, r.params.id, r.body)],

  ["get", "/home", "view", (c) => svc.home(c)],
  ["get", "/entries", "view", (c, r) => svc.recentEntries(c, Number(q(r, "limit")) || 50)],
  ["get", "/entries/:id", "view", (c, r) => svc.entry(c, r.params.id)],
  ["post", "/gifts/refresh", "edit", (c, r) => svc.refreshGifts(c, { full: r.body.full === true })],
  ["get", "/stripe", "view", (c) => stripeStatus(c)],
  ["post", "/stripe/sync", "edit", (c) => syncStripeNow(c)],
  ["get", "/alerts", "view", (c) => svc.alerts(c)],
  ["post", "/alerts/:id/resolve", "edit", (c, r) => svc.closeAlert(c, r.params.id)],

  ["get", "/deposits/waiting", "view", (c) => svc.undeposited(c)],
  ["get", "/deposits", "view", (c) => svc.deposits(c)],
  ["post", "/deposits", "edit", (c, r) => svc.deposit(c, r.body)],
  ["post", "/deposits/:id/void", "close", (c, r) => svc.undoDeposit(c, r.params.id, r.body)],

  ["get", "/money-out", "view", (c) => svc.moneyOutList(c)],
  ["post", "/money-out", "edit", (c, r) => svc.moneyOut(c, r.body)],
  ["post", "/money-out/:id/void", "close", (c, r) => svc.undoMoneyOut(c, r.params.id, r.body)],
  ["get", "/transfers", "view", (c) => svc.transferList(c)],
  ["post", "/transfers", "edit", (c, r) => svc.transfer(c, r.body)],
  ["post", "/payees", "edit", (c, r) => svc.addPayee(c, r.body)],
  ["post", "/payees/:id", "edit", (c, r) => svc.editPayee(c, r.params.id, r.body)],

  ["post", "/bank/accounts", "edit", (c, r) => svc.addBankAccount(c, r.body)],
  ["post", "/bank/accounts/new", "edit", (c, r) => svc.addNewBankAccount(c, r.body)],
  ["post", "/bank/accounts/:id/import", "edit", (c, r) => svc.importBank(c, r.params.id, r.body)],
  ["get", "/bank/accounts/:id/lines", "view", (c, r) => svc.bankLines(c, r.params.id, q(r, "show"))],
  ["post", "/bank/lines/:id/match", "edit", (c, r) => svc.matchLine(c, r.params.id, r.body)],
  ["post", "/bank/lines/:id/unmatch", "edit", (c, r) => svc.unmatchLine(c, r.params.id)],
  ["post", "/bank/lines/:id/ignore", "edit", (c, r) => svc.ignoreLine(c, r.params.id, r.body)],
  ["post", "/bank/lines/:id/post", "edit", (c, r) => svc.postLine(c, r.params.id, r.body)],
  ["post", "/bank/lines/:id/unpost", "edit", (c, r) => svc.unpostLine(c, r.params.id)],
  ["get", "/bank/accounts/:id/reconciliation", "view", (c, r) => svc.reconciliation(c, r.params.id)],
  ["post", "/bank/accounts/:id/reconciliation", "edit", (c, r) => svc.reconcileStart(c, r.params.id, r.body)],
  ["post", "/bank/reconciliations/:id/tick", "edit", (c, r) => svc.reconcileTick(c, r.params.id, r.body)],
  ["post", "/bank/reconciliations/:id/finish", "edit", (c, r) => svc.reconcileFinish(c, r.params.id)],
  ["post", "/bank/reconciliations/:id/abandon", "edit", (c, r) => svc.reconcileAbandon(c, r.params.id)],

  ["get", "/close/review", "view", (c, r) => svc.closeReview(c, q(r, "through"))],
  ["get", "/close/history", "view", (c) => svc.closeHistory(c)],
  ["post", "/close", "close", (c, r) => svc.close(c, r.body)],
  ["post", "/close/reopen", "close", (c, r) => svc.reopen(c, r.body)],

  ["get", "/budget", "view", (c, r) => svc.budget(c, Number(q(r, "fiscalYear")), Number(q(r, "throughMonth")))],
  ["post", "/budget", "edit", (c, r) => svc.saveBudget(c, r.body)],
  // Bringing in ChurchTrac books: reading and previewing post nothing, but take the file in the body, so they are POSTs.
  ["post", "/import/books/read", "edit", (c, r) => books.readBooks(c, r.body)],
  ["post", "/import/books/report", "edit", (c, r) => books.readReport(c, r.body)],
  ["post", "/import/books/opening/preview", "edit", (c, r) => books.previewOpening(c, r.body)],
  ["post", "/import/books/opening", "close", (c, r) => books.openBooks(c, r.body)],
  ["post", "/import/books/preview", "edit", (c, r) => books.previewBooks(c, r.body)],
  ["post", "/import/books/check", "edit", (c, r) => books.checkBooks(c, r.body)],
  ["post", "/import/books", "edit", (c, r) => books.importBooksNow(c, r.body)],
  ["get", "/import/books", "view", (c) => books.booksImports(c)],
  ["post", "/import/books/:id/undo", "close", (c, r) => books.undoBooks(c, r.params.id, r.body)],

  // Smart plan: fill a deposit or a bill from a photo. Reading writes nothing; the treasurer saves through the routes above.
  // Off (503 SMART_OFF) unless ANTHROPIC_API_KEY is set and the church is named in SMART_CHURCH_IDS (see SmartRead.ts).
  ["get", "/smart", "view", (c) => smart.smartStatus(c)],
  ["post", "/smart/read-photo", "edit", (c, r) => smart.readPhoto(c, r.body)],
  ["post", "/smart/match-people", "edit", (c, r) => smart.matchPeople(c, r.body)],
  ["post", "/smart/photos", "edit", (c, r) => smart.keepPhoto(c, r.body)],
  ["get", "/smart/photos/:source/:id", "view", (c, r) => smart.photoOf(c, r.params.source, r.params.id)],
  ["post", "/smart/photo-outcome", "edit", (c, r) => keeper.photoOutcome(c, r.body)],
  // Smart plan: the bookkeeper ("Prepared for you"). Same switch. Approving runs the Bank page's own posting and matching
  // as the user; nothing is added to the books without that click. Month-end pages need Close, like closing itself.
  ["get", "/smart/bookkeeper/count", "view", (c) => keeper.preparedCount(c)],
  ["get", "/smart/bookkeeper", "view", (c) => keeper.prepared(c)],
  ["post", "/smart/bookkeeper/prepare", "edit", (c) => keeper.prepare(c)],
  ["post", "/smart/bookkeeper/approve", "edit", (c, r) => keeper.approve(c, r.body)],
  ["post", "/smart/bookkeeper/dismiss", "edit", (c, r) => keeper.dismiss(c, r.body)],
  ["post", "/smart/bookkeeper/month-end", "close", (c, r) => keeper.monthEnd(c, r.body)],
  ["post", "/smart/bookkeeper/board-report", "close", (c, r) => keeper.boardReport(c, r.body)],
  ["post", "/smart/bookkeeper/board-report/used", "close", (c, r) => keeper.boardReportUsed(c, r.body)],
  ["get", "/smart/bookkeeper/usage", "view", (c) => keeper.usage(c)],
  ["get", "/smart/bookkeeper/last-request", "view", (c) => keeper.lastRequest(c)],

  ["get", "/reports/funds", "view", (c, r) => svc.reportFunds(c, q(r, "from"), q(r, "to"))],
  ["get", "/reports/activities", "view", (c, r) => svc.reportActivities(c, q(r, "from"), q(r, "to"))],
  ["get", "/reports/position", "view", (c, r) => svc.reportPosition(c, q(r, "asOf"))],
  ["get", "/reports/board-pack", "view", (c, r) => svc.reportBoardPack(c, Number(q(r, "fiscalYear")), Number(q(r, "month")), q(r, "churchName") || "Church")]
];

/** What a user may do, from the permissions in their token. */
export function allowed(au: Pick<AuthenticatedUser, "checkAccess">, need: Need): boolean {
  const has = (p: { contentType: string; action: string }) => au.checkAccess(p as Parameters<AuthenticatedUser["checkAccess"]>[0]);
  if (need === "close") return has(Permissions.accounting.close);
  if (need === "edit") return has(Permissions.accounting.edit);
  return has(Permissions.accounting.view) || has(Permissions.accounting.edit) || has(Permissions.accounting.close);
}

// Ledger refusals are the treasurer's to read ("the books are closed through March 31"), so they
// go back as they are. Anything else is our bug or the database: logged, and not shown.
const NOT_FOUND = new Set(["NOT_FOUND", "UNKNOWN_FUND", "UNKNOWN_ACCOUNT"]);
// Not the treasurer's to fix: the Smart plan is off for this church, or the photo reader could not be reached.
const UNAVAILABLE = new Set(["SMART_OFF", "READER_DOWN"]);

export function errorReply(err: unknown): { status: number; body: { error: { code: string; message: string } } } {
  if (err instanceof LedgerError) {
    const status = NOT_FOUND.has(err.code) ? 404 : UNAVAILABLE.has(err.code) ? 503 : err.code === "CHURCH_NOT_SET_UP" ? 409 : 400;
    return { status, body: { error: { code: err.code, message: err.message } } };
  }
  return { status: 500, body: { error: { code: "SERVER_ERROR", message: "Something went wrong on our side. Nothing was changed." } } };
}

type Authenticate = (req: express.Request, res: express.Response) => Promise<AuthenticatedUser>;

// B1's own check: a login token (JWT) or an API key. Loaded on first use, since it pulls in the membership module.
const b1Authenticate: Authenticate = async (req, res) => {
  const { CustomAuthProvider } = await import("../../shared/infrastructure/CustomAuthProvider.js");
  const principal = await new CustomAuthProvider().getUser(req, res, () => undefined);
  return new AuthenticatedUser(principal);
};

/** Who is acting, as stored on entries: readable first, exact second. At most 64 characters, the most an entry keeps. */
export function whoIs(au: Pick<AuthenticatedUser, "id" | "firstName" | "lastName" | "email">): string {
  const name = `${au.firstName ?? ""} ${au.lastName ?? ""}`.replace(/\s+/g, " ").trim() || au.email || "user";
  return `${name.slice(0, 48)} (${au.id})`.slice(0, 64);
}

/** What goes in the log for an unexpected error: database errors carry the whole SQL and its values (names, amounts), so only the kind, code and where it happened. */
export function safeError(err: unknown) {
  const e = err as { name?: string; code?: string; errno?: number; message?: string; stack?: string; sql?: string };
  const message = e?.sql ? `database error ${e.code ?? e.errno ?? ""}`.trim() : String(e?.message ?? err).slice(0, 300);
  return { name: e?.name, code: e?.code, message, at: String(e?.stack ?? "").split("\n").filter((l) => l.trim().startsWith("at ")).slice(0, 6).join(" | ") };
}

export function createAccountingRouter(opts: { authenticate?: Authenticate } = {}): express.Router {
  const authenticate = opts.authenticate ?? b1Authenticate;
  const router = express.Router();
  for (const [method, path, need, handler] of ROUTES) {
    router[method](path, async (req, res) => {
      try {
        // A missing, forged or expired token must read as "not logged in", whatever the auth code throws.
        const au = await authenticate(req, res).catch((): null => null);
        if (!au?.id || !au.churchId) return void res.status(401).json({ error: { code: "NOT_LOGGED_IN", message: "Please log in." } });
        if (!allowed(au, need)) return void res.status(403).json({ error: { code: "NOT_ALLOWED", message: "Your role doesn't include this part of accounting." } });
        const db = accountingDb();
        if (!db) return void res.status(503).json({ error: { code: "ACCOUNTING_OFF", message: "Accounting isn't available on this server yet." } });
        const ctx: Ctx = { db, giving: givingDb(), membership: membershipDb(), churchId: au.churchId, who: whoIs(au) };
        const body = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? (req.body as Record<string, unknown>) : {};
        const result = await handler(ctx, { params: req.params as Record<string, string>, query: req.query as Record<string, unknown>, body });
        res.json(result ?? {});
      } catch (err) {
        const reply = errorReply(err);
        if (reply.status === 500) console.error(`[accounting] ${method.toUpperCase()} ${path} failed:`, safeError(err));
        res.status(reply.status).json(reply.body);
      }
    });
  }
  return router;
}
