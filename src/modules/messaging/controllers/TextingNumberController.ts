import { controller, httpGet, httpPost } from "inversify-express-utils";
import express from "express";
import { EncryptionHelper } from "@churchapps/apihelper";
import { MessagingBaseController } from "./MessagingBaseController.js";
import { TextingNumber } from "../models/index.js";
import { Environment } from "../../../shared/helpers/Environment.js";
import { Permissions } from "../../../shared/helpers/Permissions.js";
import { RepoManager } from "../../../shared/infrastructure/RepoManager.js";
import type { MembershipRepos } from "../helpers/ForeignRepos.js";
import { SmsOptOutHelper } from "../helpers/SmsOptOutHelper.js";
import { AppUrlHelper } from "../../../shared/helpers/AppUrlHelper.js";
import { TelnyxNumberHelper, type TelnyxSettings, type TextingNumberDetails } from "../helpers/TelnyxNumberHelper.js";

// Flock & Fund: "Get a texting number". The church fills in one short form and we do the rest on our own Telnyx
// account. The whole feature is off (available: false, POST answers 503) until TELNYX_API_KEY is set on the server
// AND the church is named in TELNYX_CHURCH_IDS (or that is *). A church that already has a number keeps it either way.
// Figma: page "Texting (staff)" (73:2).

const RECHECK_AFTER_MS = 10 * 60 * 1000;
const US = /^(us|usa|united states.*)$/i;
const offered = (churchId: string) => !!Environment.telnyxApiKey && (Environment.telnyxChurchIds.includes("*") || Environment.telnyxChurchIds.includes(churchId));
const busy = new Set<string>(); // churches with a request in flight in this process; the table's unique index covers the rest

@controller("/messaging/texting/number")
export class TextingNumberController extends MessagingBaseController {
  private settings(): TelnyxSettings {
    return { apiKey: Environment.telnyxApiKey, apiUrl: Environment.telnyxApiUrl, dailySpendLimit: Environment.telnyxDailySpendLimit, optInUrl: Environment.telnyxOptInUrl };
  }

  // The carriers check how people agree to texts: by default point them at the church's own public texting page
  // (B1App /texting, which explains the program and how to join and stop). TELNYX_OPT_IN_URL still wins when set.
  private async settingsFor(churchId: string): Promise<TelnyxSettings> {
    const base = this.settings();
    if (base.optInUrl) return base;
    const membership = await RepoManager.getRepos<MembershipRepos>("membership");
    const church = await membership.church.loadById(churchId);
    return church?.subDomain ? { ...base, optInUrl: AppUrlHelper.b1AppUrl(church.subDomain) + "/texting" } : base;
  }

  private save = (row: TextingNumber) => this.repos.textingNumber.update(row);

  private readDetails(row: TextingNumber | null): TextingNumberDetails | null {
    if (!row?.details) return null;
    try { return JSON.parse(EncryptionHelper.decrypt(row.details)) as TextingNumberDetails; } catch { return null; }
  }

  // The church's texting provider becomes Telnyx on our account the moment the carriers approve the number.
  private async switchOn(churchId: string, phoneNumber: string) {
    const existing = this.repos.textingProvider.convertAllToModel(await this.repos.textingProvider.loadByChurchId(churchId))[0];
    if (existing?.provider === "Telnyx" && !existing.apiKey && existing.fromNumber === phoneNumber && existing.enabled) return;
    await this.repos.textingProvider.save({ id: existing?.id, churchId, provider: "Telnyx", apiKey: "", apiSecret: "", fromNumber: phoneNumber, enabled: true });
  }

  private async view(churchId: string, row: TextingNumber | null, au: { firstName?: string; lastName?: string; email?: string }) {
    // Toll-free numbers are a United States thing, so a church elsewhere is not offered one.
    const membership = await RepoManager.getRepos<MembershipRepos>("membership");
    const church = await membership.church.load(churchId, churchId);
    const inUs = !church?.country || US.test(church.country.trim());
    const available = offered(churchId) && inUs;
    const details = this.readDetails(row);
    const shown = details ? { ...details, ein: TelnyxNumberHelper.maskEin(details.ein) } : null;
    let prefill: Partial<TextingNumberDetails> | null = null;
    if (!details) {
      prefill = {
        legalName: church?.name || "",
        address1: church?.address1 || "",
        city: church?.city || "",
        state: (inUs && TelnyxNumberHelper.stateName(church?.state || "")) || church?.state || "",
        zip: church?.zip || "",
        website: "",
        contactFirstName: au.firstName || "",
        contactLastName: au.lastName || "",
        contactEmail: au.email || "",
        contactPhone: "",
        ein: "",
        monthlyVolume: "1,000"
      };
    }
    const status = !row || (row.status === "starting" && !row.verificationId) ? (row ? "starting" : "none") : row.status;
    return {
      available,
      status,
      phoneNumber: row?.phoneNumber || null,
      reason: row?.reason || null,
      requestedAt: row?.requestedAt || null,
      details: shown || prefill,
      sentThisMonth: status === "ready" ? await this.repos.textingNumber.sentThisMonth(churchId) : 0
    };
  }

  @httpGet("/")
  public async get(req: express.Request<{}, {}, null>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.texting.send)) return this.json({}, 401);
      let row = await this.repos.textingNumber.loadByChurchId(au.churchId);
      const stale = !row?.checkedAt || Date.now() - new Date(row.checkedAt).getTime() > RECHECK_AFTER_MS || req.query.refresh === "1";
      if (row && row.status === "waiting" && Environment.telnyxApiKey && stale) {
        try { row = await TelnyxNumberHelper.refresh(this.settings(), row, this.save); } catch (e) { console.error("Telnyx status check failed:", TelnyxNumberHelper.errorText(e)); }
        if (row.status === "ready" && row.phoneNumber) await this.switchOn(au.churchId, row.phoneNumber);
      }
      return this.view(au.churchId, row, au);
    });
  }

  @httpPost("/")
  public async request(req: express.Request<{}, {}, Record<string, unknown>>, res: express.Response): Promise<unknown> {
    return this.actionWrapper(req, res, async (au) => {
      if (!au.checkAccess(Permissions.texting.send)) return this.json({}, 401);
      if (!offered(au.churchId)) return this.json({ error: "Texting numbers are not switched on yet." }, 503);
      const membership = await RepoManager.getRepos<MembershipRepos>("membership");
      const country = ((await membership.church.load(au.churchId, au.churchId))?.country || "").trim();
      if (country && !US.test(country)) return this.json({ error: "Texting numbers are only for churches in the United States for now." }, 400);
      let row = await this.repos.textingNumber.loadByChurchId(au.churchId);
      if (row && (row.status === "waiting" || row.status === "ready")) return this.json({ error: "Your church already has a texting number." }, 409);
      const { details, errors } = TelnyxNumberHelper.check(req.body || {}, this.readDetails(row));
      if (errors.length) return this.json({ error: errors[0].message, errors }, 400);
      if (busy.has(au.churchId)) return this.json({ error: "We are already working on this. Give it a moment." }, 409);
      busy.add(au.churchId);
      try {
        if (!row) row = await this.repos.textingNumber.create(au.churchId);
        row.details = EncryptionHelper.encrypt(JSON.stringify(details));
        await this.save(row);
        try {
          row = await TelnyxNumberHelper.request(await this.settingsFor(au.churchId), row, details, SmsOptOutHelper.inboundUrl(au.churchId), this.save);
        } catch (e) {
          console.error("Telnyx number request failed:", TelnyxNumberHelper.errorText(e));
          return this.json({ error: "We couldn't finish asking for your number. Nothing is lost: please try again in a few minutes." }, 502);
        }
        return this.view(au.churchId, row, au);
      } finally {
        busy.delete(au.churchId);
      }
    });
  }
}
