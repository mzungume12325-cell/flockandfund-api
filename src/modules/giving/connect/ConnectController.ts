import { controller, httpGet, httpPost } from "inversify-express-utils";
import express from "express";
import { GivingBaseController } from "../controllers/GivingBaseController.js";
import { Permissions } from "../../../shared/helpers/Permissions.js";
import { Environment } from "../../../shared/helpers/Environment.js";
import { RepoManager } from "../../../shared/infrastructure/RepoManager.js";
import type { MembershipLookupRepos } from "../controllers/types.js";
import { originAllowed, parseOrigins } from "../../../corsPolicy.js";
import { ConnectPlatform } from "./ConnectPlatform.js";
import { ConnectService } from "./ConnectService.js";

const PAGE = "/online-giving";

/** Where Stripe sends the treasurer back to: our staff site, or the local one while developing. */
export function returnUrlFor(origin: string | undefined, adminRoot: string, corsOrigins: string | undefined): string {
  const local = !!origin && /^http:\/\/localhost(:\d+)?$/.test(origin);
  const listed = !!origin && !!parseOrigins(corsOrigins) && originAllowed(origin, parseOrigins(corsOrigins));
  return ((local || listed ? origin! : adminRoot) || "").replace(/\/+$/, "") + PAGE;
}

// A church's own Stripe account under Flock & Fund ("Online giving" in the staff app).
@controller("/giving/connect")
export class ConnectController extends GivingBaseController {
  @httpGet("/status")
  public async status(req: express.Request, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.settings.edit)) return this.json({ error: "Only someone who can change settings can see this." }, 401);
      try {
        return await ConnectService.status(au.churchId, this.repos.gateway);
      } catch (err) {
        console.error("[connect] status failed:", (err as Error)?.message);
        return this.json({ error: "Stripe could not be reached. Try again in a minute." }, 502);
      }
    });
  }

  /**
   * A one-time key for Stripe's embedded balance and payouts views in the staff app. Always for the signed-in
   * church's own account (from its gateway row); nothing in the request picks the account.
   */
  @httpPost("/session")
  public async session(req: express.Request, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.settings.edit)) return this.json({ error: "Only someone who can change settings can see this." }, 401);
      if (!ConnectPlatform.enabled()) return this.json({ error: "Online giving through Flock & Fund is " + ConnectPlatform.offReason() + "." }, 503);
      try {
        const session = await ConnectService.accountSession(au.churchId, this.repos.gateway);
        if (!session) return this.json({ error: "Your church has no Stripe account with us yet. Set up online giving first." }, 409);
        return session;
      } catch (err) {
        console.error("[connect] session failed:", (err as Error)?.message);
        return this.json({ error: "Stripe could not be reached. Try again in a minute." }, 502);
      }
    });
  }

  /** Open the church's Stripe account if it has none yet, then hand back Stripe's sign-up page. */
  @httpPost("/link")
  public async link(req: express.Request, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.settings.edit)) return this.json({ error: "Only someone who can change settings can do this." }, 401);
      if (!ConnectPlatform.enabled()) return this.json({ error: "Online giving through Flock & Fund is " + ConnectPlatform.offReason() + "." }, 503);
      try {
        const membership = await RepoManager.getRepos<MembershipLookupRepos>("membership");
        const church = await membership.church.loadById(au.churchId);
        if (!church) return this.json({ error: "Church not found" }, 404);
        const accountId = await ConnectService.start(au.churchId, { name: String(church.name || "Church"), email: au.email }, this.repos.gateway);
        const url = await ConnectService.onboardingLink(accountId, returnUrlFor(req.get("origin"), Environment.b1AdminRoot, process.env.CORS_ORIGINS));
        return { url };
      } catch (err) {
        const message = (err as Error)?.message || "";
        console.error("[connect] link failed:", message);
        return this.json({ error: /own Stripe key/.test(message) ? message : "Stripe could not start the sign-up. Try again in a minute." }, 400);
      }
    });
  }
}
