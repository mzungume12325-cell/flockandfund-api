import { controller, httpGet, httpPost, httpDelete, requestParam } from "inversify-express-utils";
import express from "express";
import axios from "axios";
import { MessagingBaseController } from "./MessagingBaseController.js";
import { TextingProvider, SentText, DeliveryLog } from "../models/index.js";
import { EncryptionHelper } from "@churchapps/apihelper";
import { getProvider, type TextingProviderConfig } from "@churchapps/texting";
import { Environment } from "../../../shared/helpers/Environment.js";
import { Permissions } from "../../../shared/helpers/Permissions.js";
import { TextingConfigHelper } from "../helpers/TextingConfigHelper.js";
import { MergeFieldHelper } from "../helpers/MergeFieldHelper.js";
import { SmsOptOutHelper } from "../helpers/SmsOptOutHelper.js";
import { AppUrlHelper } from "../../../shared/helpers/AppUrlHelper.js";
import { ChurchTextSender } from "../helpers/ChurchTextSender.js";
import { SmsConsentHelper, SMS_MONTHLY_MAX } from "../helpers/SmsConsentHelper.js";
import { RepoManager } from "../../../shared/infrastructure/RepoManager.js";
import type { MembershipRepos } from "../helpers/ForeignRepos.js";

interface GroupMemberDetail {
  personId: string;
  displayName: string;
  firstName: string;
  lastName: string;
  mobilePhone: string;
  optedOut: boolean;
  // Flock & Fund: agreed to get texts (see SmsConsentHelper). Without it nobody is texted.
  agreed: boolean;
}

// One row of the membership API's /groupmembers response; only the fields read here.
interface GroupMemberApiRow {
  personId: string;
  person?: {
    name?: { display?: string; first?: string; last?: string };
    contactInfo?: { mobilePhone?: string };
    smsOptedOut?: boolean | number;
    smsConsentDate?: Date | string | null;
  };
}

interface CategorizedRecipients {
  eligible: GroupMemberDetail[];
  optedOut: GroupMemberDetail[];
  notAgreed: GroupMemberDetail[];
  noPhone: GroupMemberDetail[];
}

@controller("/messaging/texting")
export class TextingController extends MessagingBaseController {

  @httpGet("/providers")
  public async getProviders(req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.texting.send) && !au.checkAccess(Permissions.settings.edit)) return this.json({}, 401);
      const providers = await this.repos.textingProvider.loadByChurchId(au.churchId);
      const result = this.repos.textingProvider.convertAllToModel(providers);
      // Never return raw credentials to the frontend
      return result.map((p: TextingProvider) => ({ ...p, apiKey: p.apiKey ? "********" : "", apiSecret: p.apiSecret ? "********" : "" }));
    });
  }

  // Any signed-in church user: lets reminder editors and member settings show "Text" only when the church can send texts.
  @httpGet("/status")
  public async getStatus(req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.churchId) return this.json({}, 401);
      const providers = this.repos.textingProvider.convertAllToModel(await this.repos.textingProvider.loadByChurchId(au.churchId));
      return { enabled: !!providers[0]?.enabled }; // TextingConfigHelper.load uses only the first row, so match it without decrypting credentials
    });
  }

  // Webhook URL the church pastes into its provider so STOP replies opt people out here too.
  @httpGet("/inboundUrl")
  public async getInboundUrl(req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.texting.send) && !au.checkAccess(Permissions.settings.edit)) return this.json({}, 401);
      return { url: SmsOptOutHelper.inboundUrl(au.churchId) };
    });
  }

  // Unauthenticated provider webhook; the HMAC token in the path ties it to one church. STOP opts out, START opts in (and counts
  // as agreeing to texts), HELP gets the church's help reply. On toll-free numbers the carrier itself confirms STOP and START,
  // so we only answer HELP. Anything else is acknowledged and ignored.
  @httpPost("/inbound/:churchId/:token")
  public async inbound(@requestParam("churchId") churchId: string, @requestParam("token") token: string, req: express.Request<{}, {}, unknown>, res: express.Response): Promise<unknown> {
    return this.actionWrapperAnon(req, res, async () => {
      if (!SmsOptOutHelper.verify(churchId, token)) return this.json({}, 401);
      const { from, text } = SmsOptOutHelper.parse(req.body);
      if (from && SmsOptOutHelper.isStart(text)) return { optedIn: await SmsOptOutHelper.optIn(churchId, from) };
      if (from && SmsConsentHelper.isHelp(text)) return { helped: await this.sendHelp(churchId, from) };
      if (!from || !SmsOptOutHelper.isStop(text)) return { optedOut: 0 };
      return { optedOut: await SmsOptOutHelper.optOut(churchId, from) };
    });
  }

  // ---- Flock & Fund: texting consent (SmsConsentHelper). ----

  /** What the church's public texting page shows (no sign-in): name, number to text START to, and how to get help. */
  @httpGet("/program/:churchId")
  public async program(@requestParam("churchId") churchId: string, req: express.Request, res: express.Response): Promise<unknown> {
    return this.actionWrapperAnon(req, res, async () => {
      const info = await this.programInfo(churchId);
      if (!info) return this.json({}, 404);
      return info;
    });
  }

  /** The signed-in member's own texting agreement. */
  @httpGet("/consent")
  public async myConsent(req: express.Request, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.churchId || !au.personId) return this.json({}, 401);
      return this.consentView(au.churchId, au.personId);
    });
  }

  /** The member ticks or unticks "Text me". Ticking sends one confirming text when the church can text and the number is not blocked by an earlier STOP. */
  @httpPost("/consent")
  public async setMyConsent(req: express.Request<{}, {}, { agree?: boolean }>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.churchId || !au.personId) return this.json({}, 401);
      const before = await this.loadPerson(au.churchId, au.personId);
      if (!before) return this.json({ error: "Person not found" }, 404);
      let confirmationSent = false;
      if (req.body?.agree === true) {
        if (!(before.mobilePhone || "").trim()) return this.json({ error: "Add a mobile number first" }, 400);
        if (!SmsConsentHelper.agreed(before)) {
          await SmsConsentHelper.record(au.churchId, au.personId, "member");
          if (!SmsConsentHelper.optedOut(before) && (await ChurchTextSender.available(au.churchId))) {
            const sent = await ChurchTextSender.send(au.churchId, before.mobilePhone.trim(), SmsConsentHelper.confirmText(await this.loadChurchName(au.churchId)));
            confirmationSent = sent.success;
          }
        }
      } else if (req.body?.agree === false) await SmsConsentHelper.clear(au.churchId, au.personId);
      else return this.json({ error: "agree must be true or false" }, 400);
      // The Texts box is the member's one switch for texts, so keep the old "Text messages" preference in step with it.
      const pref = await this.repos.notificationPreference.loadByPersonId(au.churchId, au.personId);
      if (pref && !!pref.allowSms !== req.body.agree) await this.repos.notificationPreference.save({ ...pref, allowSms: req.body.agree });
      return { ...(await this.consentView(au.churchId, au.personId)), confirmationSent };
    });
  }

  /** Staff: a person's texting agreement, for the Texts card on the person page. */
  @httpGet("/consent/:personId")
  public async personConsent(@requestParam("personId") personId: string, req: express.Request, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.people.edit) && !au.checkAccess(Permissions.texting.send)) return this.json({}, 401);
      const view = await this.consentView(au.churchId, personId);
      return view || this.json({}, 404);
    });
  }

  /** Staff record a yes given in person or on paper (agree: true), or remove an agreement (agree: false). Staff can never undo a STOP: only the person can, by texting START. */
  @httpPost("/consent/:personId")
  public async setPersonConsent(@requestParam("personId") personId: string, req: express.Request<{}, {}, { agree?: boolean }>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.people.edit)) return this.json({}, 401);
      const person = await this.loadPerson(au.churchId, personId);
      if (!person) return this.json({}, 404);
      if (req.body?.agree === true) {
        if (SmsConsentHelper.optedOut(person)) return this.json({ error: "They replied STOP. Only they can turn texts back on, by texting START." }, 400);
        if (!SmsConsentHelper.agreed(person)) await SmsConsentHelper.record(au.churchId, personId, "staff");
      } else if (req.body?.agree === false) await SmsConsentHelper.clear(au.churchId, personId);
      else return this.json({ error: "agree must be true or false" }, 400);
      return this.consentView(au.churchId, personId);
    });
  }

  private async loadPerson(churchId: string, personId: string) {
    const membershipRepos = await RepoManager.getRepos<MembershipRepos>("membership");
    return (await membershipRepos.person.loadByIds(churchId, [personId]))[0] || null;
  }

  private async consentView(churchId: string, personId: string) {
    const person = await this.loadPerson(churchId, personId);
    if (!person) return null;
    const number = await this.repos.textingNumber.loadByChurchId(churchId);
    return {
      mobilePhone: (person.mobilePhone || "").trim(),
      agreed: SmsConsentHelper.agreed(person),
      agreedDate: person.smsConsentDate ? new Date(person.smsConsentDate) : null,
      source: person.smsConsentSource || null,
      optedOut: SmsConsentHelper.optedOut(person),
      churchCanText: await ChurchTextSender.available(churchId),
      churchNumber: number?.phoneNumber || null
    };
  }

  /** Public facts about a church's texting, for its public page and the HELP reply. */
  private async programInfo(churchId: string): Promise<{ churchName: string; subDomain: string; phoneNumber: string | null; helpContact: string; monthlyMax: number } | null> {
    const membershipRepos = await RepoManager.getRepos<MembershipRepos>("membership");
    const church = await membershipRepos.church.loadById(churchId);
    if (!church) return null;
    const number = await this.repos.textingNumber.loadByChurchId(churchId);
    let helpContact = "";
    if (number?.details) {
      try { helpContact = (JSON.parse(EncryptionHelper.decrypt(number.details)) as { contactEmail?: string }).contactEmail || ""; } catch { helpContact = ""; }
    }
    return { churchName: church.name || "", subDomain: church.subDomain || "", phoneNumber: number?.phoneNumber || null, helpContact: helpContact || Environment.supportEmail || "", monthlyMax: SMS_MONTHLY_MAX };
  }

  private async sendHelp(churchId: string, to: string): Promise<boolean> {
    const info = await this.programInfo(churchId);
    if (!info) return false;
    const sent = await ChurchTextSender.send(churchId, to, SmsConsentHelper.helpText(info.churchName, info.helpContact));
    return sent.success;
  }

  @httpPost("/providers")
  public async saveProvider(req: express.Request<{}, {}, TextingProvider[]>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.texting.send)) return this.json({}, 401);
      const saved = await Promise.all(
        req.body.map(async (provider) => {
          provider.churchId = au.churchId;

          // Load existing record if we need to preserve masked credentials
          let existing: TextingProvider | null = null;
          if (provider.apiKey === "********" || provider.apiSecret === "********") {
            const rows = await this.repos.textingProvider.loadByChurchId(au.churchId);
            const arr = this.repos.textingProvider.convertAllToModel(rows);
            if (arr.length > 0) existing = arr[0];
          }

          // Encrypt new values or keep existing for masked ones
          if (provider.apiKey && provider.apiKey !== "********") {
            provider.apiKey = EncryptionHelper.encrypt(provider.apiKey);
          } else if (provider.apiKey === "********" && existing) {
            provider.apiKey = existing.apiKey;
          }

          if (provider.apiSecret && provider.apiSecret !== "********") {
            provider.apiSecret = EncryptionHelper.encrypt(provider.apiSecret);
          } else if (provider.apiSecret === "********" && existing) {
            provider.apiSecret = existing.apiSecret;
          }
          return this.repos.textingProvider.save(provider);
        })
      );
      const result = this.repos.textingProvider.convertAllToModel(saved);
      return result.map((p: TextingProvider) => ({ ...p, apiSecret: "********", apiKey: "********" }));
    });
  }

  @httpDelete("/providers/:id")
  public async deleteProvider(@requestParam("id") id: string, req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.texting.send)) return this.json({}, 401);
      await this.repos.textingProvider.delete(au.churchId, id);
      return this.json({});
    });
  }

  @httpGet("/credits")
  public async getCredits(req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      const config = await this.getProviderConfig(au.churchId);
      if (!config) return { configured: false, supported: false };
      if (config.providerName.toLowerCase() !== "ministrystuff") return { configured: true, supported: false };
      try {
        const url = Environment.ministryStuffApi + "/check/credits?churchId=" + encodeURIComponent(au.churchId) + "&creditType=texting";
        const resp = await axios.get<Record<string, unknown>>(url, { headers: { "X-Service-Key": Environment.ministryStuffServiceKey } });
        return { configured: true, supported: true, ...resp.data };
      } catch {
        return { configured: true, supported: true, hasCredits: false, error: "unavailable" };
      }
    });
  }

  @httpGet("/preview/:groupId")
  public async previewGroup(@requestParam("groupId") groupId: string, req: express.Request, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.texting.send)) return this.json({}, 401);
      const members = await this.getGroupMemberDetails(au.churchId, groupId, au.jwt);
      const { eligible, optedOut, notAgreed, noPhone } = this.categorizeRecipients(members);
      return {
        totalMembers: members.length,
        eligibleCount: eligible.length,
        optedOutCount: optedOut.length,
        notAgreedCount: notAgreed.length,
        noPhoneCount: noPhone.length,
        eligible: eligible.map(m => ({ personId: m.personId, displayName: m.displayName })),
        optedOut: optedOut.map(m => ({ personId: m.personId, displayName: m.displayName })),
        notAgreed: notAgreed.map(m => ({ personId: m.personId, displayName: m.displayName })),
        noPhone: noPhone.map(m => ({ personId: m.personId, displayName: m.displayName }))
      };
    });
  }

  @httpPost("/preview")
  public async previewPeople(req: express.Request<{}, {}, { personIds?: string[] }>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.texting.send)) return this.json({}, 401);
      const personIds = req.body?.personIds || [];
      const members = personIds.length ? await this.getPersonDetails(au.churchId, personIds) : [];
      const { eligible, optedOut, notAgreed, noPhone } = this.categorizeRecipients(members);
      return { totalMembers: members.length, eligibleCount: eligible.length, optedOutCount: optedOut.length, notAgreedCount: notAgreed.length, noPhoneCount: noPhone.length };
    });
  }

  @httpPost("/send")
  public async sendToGroup(req: express.Request<{}, {}, { groupId?: string; personIds?: string[]; message: string }>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.texting.send)) return this.json({}, 401);
      const { groupId, personIds, message } = req.body;
      if ((!groupId && !personIds?.length) || !message) return this.json({ error: "groupId or personIds, and message are required" }, 400);

      const config = await this.getProviderConfig(au.churchId);
      if (!config) return this.json({ error: "No texting provider configured" }, 400);

      const members = groupId ? await this.getGroupMemberDetails(au.churchId, groupId, au.jwt) : await this.getPersonDetails(au.churchId, personIds || []);
      const { eligible, optedOut, notAgreed, noPhone } = this.categorizeRecipients(members);

      if (eligible.length === 0) return this.json({ error: notAgreed.length ? "Nobody in this group has agreed to get texts yet" : "No eligible recipients" }, 400);

      const provider = getProvider(config.providerName);

      // Auto-subscribe eligible numbers if provider supports it
      if (provider.capabilities.addSubscriber) {
        await Promise.allSettled(
          eligible.map(m => provider.addSubscriber(config, m.mobilePhone, { firstName: m.firstName, lastName: m.lastName }))
        );
      }

      // Send to eligible recipients. Placeholders need one resolved text per person; otherwise a single bulk send.
      let results: { success: boolean; error?: string }[];
      if (message.includes("{{")) {
        const church = { name: await this.loadChurchName(au.churchId) };
        results = await Promise.all(eligible.map(m => provider.sendMessage(config, m.mobilePhone, MergeFieldHelper.resolve(message, m, church).slice(0, 1600))));
      } else {
        results = await provider.sendBulk(config, eligible.map(m => m.mobilePhone), message);
      }

      const successCount = results.filter(r => r.success).length;
      const failCount = results.filter(r => !r.success).length;
      if (successCount === 0 && results.length > 0 && results.every(r => r.error?.includes("insufficient_credits"))) {
        return this.json({ error: "insufficient_credits" }, 400);
      }

      const sentText: SentText = {
        churchId: au.churchId,
        groupId,
        senderPersonId: au.personId,
        message,
        recipientCount: eligible.length,
        successCount,
        failCount
      };
      const savedSentText = await this.repos.sentText.save(sentText);

      // Save per-recipient delivery logs
      const deliveryPromises: Promise<DeliveryLog>[] = [];

      eligible.forEach((m, i) => {
        const log: DeliveryLog = {
          churchId: au.churchId,
          personId: m.personId,
          contentType: "sentText",
          contentId: savedSentText.id,
          deliveryMethod: "sms",
          deliveryAddress: m.mobilePhone,
          success: results[i]?.success ?? false,
          errorMessage: results[i]?.error
        };
        deliveryPromises.push(this.repos.deliveryLog.save(log));
      });

      optedOut.forEach(m => {
        const log: DeliveryLog = {
          churchId: au.churchId,
          personId: m.personId,
          contentType: "sentText",
          contentId: savedSentText.id,
          deliveryMethod: "sms",
          deliveryAddress: m.mobilePhone,
          success: false,
          errorMessage: "Opted out of text messages"
        };
        deliveryPromises.push(this.repos.deliveryLog.save(log));
      });

      notAgreed.forEach(m => {
        deliveryPromises.push(this.repos.deliveryLog.save({ churchId: au.churchId, personId: m.personId, contentType: "sentText", contentId: savedSentText.id, deliveryMethod: "sms", deliveryAddress: m.mobilePhone, success: false, errorMessage: "Has not agreed to get texts" }));
      });

      await Promise.allSettled(deliveryPromises);

      return {
        totalMembers: members.length,
        recipientCount: eligible.length,
        successCount,
        failCount,
        optedOutCount: optedOut.length,
        notAgreedCount: notAgreed.length,
        noPhoneCount: noPhone.length
      };
    });
  }

  @httpPost("/sendPerson")
  public async sendToPerson(req: express.Request<{}, {}, { personId: string; phoneNumber: string; message: string; personName?: string }>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.texting.send)) return this.json({}, 401);
      const { personId, message, personName } = req.body;
      if (!personId || !message) return this.json({ error: "personId and message are required" }, 400);
      return this.textPerson(au, personId, message, personName);
    });
  }

  // Flock & Fund: a fixed invite (church name and a sign-in link) to one person on their record's mobile, so they can sign in by text.
  @httpPost("/invite")
  public async invitePerson(req: express.Request<{}, {}, { personId: string }>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.people.edit) && !au.checkAccess(Permissions.texting.send)) return this.json({}, 401);
      const personId = req.body?.personId;
      if (!personId) return this.json({ error: "personId is required" }, 400);
      const membershipRepos = await RepoManager.getRepos<MembershipRepos>("membership");
      const church = await membershipRepos.church.load(au.churchId, au.churchId);
      const person = (await membershipRepos.person.loadByIds(au.churchId, [personId]))[0];
      if (!person) return this.json({ error: "Person not found" }, 404);
      const url = AppUrlHelper.b1AppUrl(church?.subDomain || "") + "/mobile/login?by=phone";
      // The invite is a one-off the staff member sends at the person's request, so it does not need texting consent.
      return this.textPerson(au, personId, ChurchTextSender.inviteText(person.firstName || "", church?.name || "", url), undefined, false);
    });
  }

  /** Texts one person on the mobile number from their record. The number never comes from the request, so this can't text arbitrary phones or opted-out people. */
  private async textPerson(au: { churchId: string; personId: string }, personId: string, message: string, personName?: string, requireConsent = true): Promise<unknown> {
    const membershipRepos = await RepoManager.getRepos<MembershipRepos>("membership");
    const person = (await membershipRepos.person.loadByIds(au.churchId, [personId]))[0];
    if (!person) return this.json({ error: "Person not found" }, 404);
    const phoneNumber: string = (person.mobilePhone || "").trim();
    if (!phoneNumber) return this.json({ error: "Person has no mobile phone" }, 400);
    if (person.smsOptedOut === true || person.smsOptedOut === 1) return this.json({ error: "Person has opted out of text messages" }, 400);
    if (requireConsent && !SmsConsentHelper.agreed(person)) return this.json({ error: "Person has not agreed to get texts" }, 400);

    const config = await this.getProviderConfig(au.churchId);
    if (!config) return this.json({ error: "No texting provider configured" }, 400);

    const provider = getProvider(config.providerName);
    if (provider.capabilities.addSubscriber) {
      const parts = (personName || "").split(" ");
      await provider.addSubscriber(config, phoneNumber, { firstName: parts[0] || "", lastName: parts.slice(1).join(" ") || "" });
    }
    const resolved = message.includes("{{")
      ? MergeFieldHelper.resolve(message, { firstName: person.firstName, lastName: person.lastName, displayName: person.displayName, donorNumber: person.donorNumber }, { name: await this.loadChurchName(au.churchId) }).slice(0, 1600)
      : message;
    const result = await provider.sendMessage(config, phoneNumber, resolved);
    if (!result.success && result.error?.includes("insufficient_credits")) {
      return this.json({ error: "insufficient_credits" }, 400);
    }
    if (!result.success) console.error("❌ Text send failed:", config.providerName, result.error);

    const sentText: SentText = {
      churchId: au.churchId,
      recipientPersonId: personId,
      senderPersonId: au.personId,
      message: resolved,
      recipientCount: 1,
      successCount: result.success ? 1 : 0,
      failCount: result.success ? 0 : 1
    };
    const savedSentText = await this.repos.sentText.save(sentText);

    const log: DeliveryLog = {
      churchId: au.churchId,
      personId,
      contentType: "sentText",
      contentId: savedSentText.id,
      deliveryMethod: "sms",
      deliveryAddress: phoneNumber,
      success: result.success,
      errorMessage: result.error
    };
    await this.repos.deliveryLog.save(log);

    if (!result.success) return { recipientCount: 1, successCount: 0, failCount: 1, error: result.error };
    return { recipientCount: 1, successCount: 1, failCount: 0 };
  }

  @httpGet("/sent")
  public async getSentTexts(req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.texting.send)) return this.json({}, 401);
      const data = await this.repos.sentText.loadByChurchId(au.churchId);
      return this.repos.sentText.convertAllToModel(data);
    });
  }

  @httpGet("/sent/:id/details")
  public async getSentTextDetails(@requestParam("id") id: string, req: express.Request, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.texting.send)) return this.json({}, 401);
      const row = await this.repos.sentText.loadById(au.churchId, id);
      if (!row) return this.json({ error: "Not found" }, 404);
      const sentText = this.repos.sentText.convertToModel(row);
      const logRows = await this.repos.deliveryLog.loadByContent(au.churchId, "sentText", id);
      const deliveryLogs = this.repos.deliveryLog.convertAllToModel(logRows);
      return { sentText, deliveryLogs };
    });
  }

  private async getProviderConfig(churchId: string): Promise<(TextingProviderConfig & { providerName: string }) | null> {
    return TextingConfigHelper.load(this.repos.textingProvider, churchId);
  }

  private async loadChurchName(churchId: string): Promise<string> {
    try {
      const membershipRepos = await RepoManager.getRepos<MembershipRepos>("membership");
      const churchRow = await membershipRepos.church.load(churchId, churchId);
      return churchRow?.name || "";
    } catch {
      return "";
    }
  }

  private async getGroupMemberDetails(_churchId: string, groupId: string, jwt: string): Promise<GroupMemberDetail[]> {
    const url = Environment.membershipApi + "/groupmembers?groupId=" + groupId;
    const resp = await axios.get<GroupMemberApiRow[]>(url, { headers: { Authorization: "Bearer " + jwt } });
    const members: GroupMemberApiRow[] = resp.data || [];
    return members.map((m) => {
      const displayName: string = m.person?.name?.display || "";
      const parts = displayName.split(" ");
      return {
        personId: m.personId,
        displayName,
        firstName: m.person?.name?.first || parts[0] || "",
        lastName: m.person?.name?.last || parts.slice(1).join(" ") || "",
        mobilePhone: m.person?.contactInfo?.mobilePhone || "",
        optedOut: m.person?.smsOptedOut === true || m.person?.smsOptedOut === 1,
        agreed: SmsConsentHelper.agreed(m.person)
      };
    });
  }

  private async getPersonDetails(churchId: string, personIds: string[]): Promise<GroupMemberDetail[]> {
    const membershipRepos = await RepoManager.getRepos<MembershipRepos>("membership");
    const people = await membershipRepos.person.loadByIds(churchId, [...new Set(personIds)]);
    return people.map((p) => ({
      personId: p.id,
      displayName: p.displayName || "",
      firstName: p.firstName || "",
      lastName: p.lastName || "",
      mobilePhone: p.mobilePhone || "",
      optedOut: p.smsOptedOut === true || p.smsOptedOut === 1,
      agreed: SmsConsentHelper.agreed(p)
    }));
  }

  private categorizeRecipients(members: GroupMemberDetail[]): CategorizedRecipients {
    const eligible: GroupMemberDetail[] = [];
    const optedOut: GroupMemberDetail[] = [];
    const notAgreed: GroupMemberDetail[] = [];
    const noPhone: GroupMemberDetail[] = [];
    const seen = new Set<string>();

    for (const m of members) {
      if (!m.mobilePhone || m.mobilePhone.trim() === "") noPhone.push(m);
      else if (m.optedOut) optedOut.push(m);
      else if (!m.agreed) notAgreed.push(m);
      else {
        // Family members often share a number; text it once. Strip formatting and the US country code so variants match.
        const key = m.mobilePhone.replace(/\D/g, "").replace(/^1(\d{10})$/, "$1");
        if (seen.has(key)) continue;
        seen.add(key);
        eligible.push(m);
      }
    }

    return { eligible, optedOut, notAgreed, noPhone };
  }
}
