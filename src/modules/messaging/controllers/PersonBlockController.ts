import { controller, httpDelete, httpGet, httpPost, requestParam } from "inversify-express-utils";
import express from "express";
import { MessagingBaseController } from "./MessagingBaseController.js";

// Flock & Fund: a member blocks someone (App Review guideline 1.2). The blocked person's messages are left out of
// every conversation the member loads, and the blocked person cannot start or carry on a private conversation with
// them. Nobody is told: the blocked person sees nothing change on their side, apart from a refused private message.
@controller("/messaging/blocks")
export class PersonBlockController extends MessagingBaseController {
  // My blocks, newest first, with names for the Blocked people list.
  @httpGet("/")
  public async mine(req: express.Request, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!this.isAuthenticated(au) || !au.personId) return this.json([], 401);
      const blocks = await this.repos.personBlock.loadForPerson(au.churchId, au.personId);
      if (blocks.length === 0) return [];
      const { getMembershipModuleGateway } = await import("../../../shared/modules/MembershipModuleGateway.js");
      const people = new Map((await getMembershipModuleGateway().loadPeople(au.churchId, blocks.map((b) => b.blockedPersonId))).map((p) => [p.id, p]));
      return blocks.map((b) => ({
        personId: b.blockedPersonId,
        name: people.get(b.blockedPersonId)?.displayName || "",
        photo: people.get(b.blockedPersonId)?.photo || "",
        dateCreated: b.dateCreated
      }));
    });
  }

  @httpPost("/")
  public async block(req: express.Request<{}, {}, { personId?: string }>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!this.isAuthenticated(au) || !au.personId) return this.json({ error: "Sign in to block someone" }, 401);
      const personId = req.body?.personId;
      if (!personId || typeof personId !== "string") return this.json({ error: "personId is required" }, 400);
      if (personId === au.personId) return this.json({ error: "You can't block yourself" }, 400);
      const { getMembershipModuleGateway } = await import("../../../shared/modules/MembershipModuleGateway.js");
      const person = await getMembershipModuleGateway().loadPerson(au.churchId, personId);
      if (!person) return this.json({ error: "Person not found" }, 404);
      await this.repos.personBlock.block(au.churchId, au.personId, personId);
      return { personId, blocked: true };
    });
  }

  // authz-exempt: self-service — deletes only the caller's own block row (keyed by au.personId from the JWT).
  @httpDelete("/:personId")
  public async unblock(@requestParam("personId") personId: string, req: express.Request, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!this.isAuthenticated(au) || !au.personId) return this.json({}, 401);
      await this.repos.personBlock.unblock(au.churchId, au.personId, personId);
      return { personId, blocked: false };
    });
  }
}
