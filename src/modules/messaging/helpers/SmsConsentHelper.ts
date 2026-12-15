import { RepoManager } from "../../../shared/infrastructure/RepoManager.js";
import type { MembershipRepos } from "./ForeignRepos.js";

// Flock & Fund: texting consent. A church may only text people who agreed to get texts and did not reply STOP.
// Agreement is recorded with its date and how it was given:
//   member: the person ticked "Text me" in the member app (with the small print shown next to it)
//   staff:  church staff recorded a yes given in person or on a signed card
//   text:   the person texted START to the church's number
// Sign-in codes and invites the person asked for are not group texts and do not go through this rule.
export type SmsConsentSource = "member" | "staff" | "text";
export const SMS_CONSENT_SOURCES: SmsConsentSource[] = ["member", "staff", "text"];

// The most texts a church says it sends a person in a month (shown in the small print and on the public page).
export const SMS_MONTHLY_MAX = 8;

const HELP_WORDS = new Set(["HELP", "INFO"]);
const keyword = (text: string) => (text || "").trim().replace(/[^a-z]/gi, "").toUpperCase();

export interface SmsConsentPerson {
  smsOptedOut?: boolean | number | null;
  smsConsentDate?: Date | string | null;
}

export class SmsConsentHelper {
  static optedOut(p: SmsConsentPerson | null | undefined): boolean {
    return p?.smsOptedOut === true || p?.smsOptedOut === 1;
  }

  static agreed(p: SmsConsentPerson | null | undefined): boolean {
    return !!p?.smsConsentDate;
  }

  /** The one rule: agreed and not opted out. */
  static mayText(p: SmsConsentPerson | null | undefined): boolean {
    return this.agreed(p) && !this.optedOut(p);
  }

  static isHelp(text: string): boolean {
    return HELP_WORDS.has(keyword(text));
  }

  static isSource(value: unknown): value is SmsConsentSource {
    return typeof value === "string" && (SMS_CONSENT_SOURCES as string[]).includes(value);
  }

  /** Reply to HELP. Carriers expect who is texting, how to stop, rates, and a way to get help. */
  static helpText(churchName: string, contact: string): string {
    const name = churchName || "Your church";
    const reach = contact ? ` Questions: ${contact}.` : "";
    return `${name}: news, reminders and schedules, up to ${SMS_MONTHLY_MAX} texts a month.${reach} Msg & data rates may apply. Reply STOP to stop.`;
  }

  /** Sent once when a member ticks "Text me" in the app. */
  static confirmText(churchName: string): string {
    const name = churchName || "your church";
    return `You're signed up for texts from ${name}, up to ${SMS_MONTHLY_MAX} a month. Msg & data rates may apply. Reply HELP for help, STOP to stop.`;
  }

  static async record(churchId: string, personId: string, source: SmsConsentSource, when: Date = new Date()): Promise<void> {
    const membership = await RepoManager.getRepos<MembershipRepos>("membership");
    await membership.person.updateSmsConsent(churchId, personId, when, source);
  }

  static async clear(churchId: string, personId: string): Promise<void> {
    const membership = await RepoManager.getRepos<MembershipRepos>("membership");
    await membership.person.updateSmsConsent(churchId, personId, null, null);
  }
}
