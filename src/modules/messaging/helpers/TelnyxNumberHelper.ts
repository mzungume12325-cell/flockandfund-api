import axios from "axios";
import type { TextingNumber } from "../models/index.js";

// Flock & Fund: getting a church its own toll-free texting number on OUR Telnyx account.
// Four steps at Telnyx: find a free toll-free number, make a messaging profile whose replies come back to us,
// buy the number onto that profile, and send the carriers' verification form in the church's name.
// Every step saves what it got before the next one starts, so a retry after a failure never buys a second number.

export interface TextingNumberDetails {
  legalName: string;
  address1: string;
  city: string;
  state: string;
  zip: string;
  website: string;
  contactFirstName: string;
  contactLastName: string;
  contactEmail: string;
  contactPhone: string;
  ein: string;
  monthlyVolume: string;
}

export interface TelnyxSettings { apiKey: string; apiUrl: string; dailySpendLimit: string; optInUrl: string }
export type FieldError = { field: string; message: string };
type Saver = (row: TextingNumber) => Promise<unknown>;
type AxiosLikeError = { response?: { data?: { errors?: { code?: string; title?: string; detail?: string }[] } }; message?: string };

const STATES: Record<string, string> = {
  AL: "Alabama", AK: "Alaska", AZ: "Arizona", AR: "Arkansas", CA: "California", CO: "Colorado", CT: "Connecticut", DE: "Delaware", DC: "District of Columbia", FL: "Florida", // eslint-disable-line object-property-newline
  GA: "Georgia", HI: "Hawaii", ID: "Idaho", IL: "Illinois", IN: "Indiana", IA: "Iowa", KS: "Kansas", KY: "Kentucky", LA: "Louisiana", ME: "Maine", MD: "Maryland", // eslint-disable-line object-property-newline
  MA: "Massachusetts", MI: "Michigan", MN: "Minnesota", MS: "Mississippi", MO: "Missouri", MT: "Montana", NE: "Nebraska", NV: "Nevada", NH: "New Hampshire", NJ: "New Jersey", // eslint-disable-line object-property-newline
  NM: "New Mexico", NY: "New York", NC: "North Carolina", ND: "North Dakota", OH: "Ohio", OK: "Oklahoma", OR: "Oregon", PA: "Pennsylvania", RI: "Rhode Island", SC: "South Carolina", // eslint-disable-line object-property-newline
  SD: "South Dakota", TN: "Tennessee", TX: "Texas", UT: "Utah", VT: "Vermont", VA: "Virginia", WA: "Washington", WV: "West Virginia", WI: "Wisconsin", WY: "Wyoming" // eslint-disable-line object-property-newline
};
// What the screen offers, and the value Telnyx's form accepts for it.
export const VOLUMES = ["100", "1,000", "10,000"];
const MASK = "•••••";

const clean = (v: unknown) => (typeof v === "string" ? v.trim() : "");
const digits = (v: string) => v.replace(/\D/g, "");

export class TelnyxNumberHelper {
  // Telnyx wants the state spelled out.
  static stateName(input: string): string {
    const v = clean(input);
    if (STATES[v.toUpperCase()]) return STATES[v.toUpperCase()];
    return Object.values(STATES).find((s) => s.toLowerCase() === v.toLowerCase()) || "";
  }

  static maskEin(ein: string): string {
    const d = digits(ein || "");
    return d.length === 9 ? MASK + d.slice(5) : "";
  }

  // Tidies what the form sent and says, field by field, what is still missing. `previous` lets the tax number stay as it was when the screen sends back the masked one.
  static check(input: Partial<Record<keyof TextingNumberDetails, unknown>> & { promise?: unknown }, previous?: TextingNumberDetails | null): { details: TextingNumberDetails; errors: FieldError[] } {
    const errors: FieldError[] = [];
    const need = (field: keyof TextingNumberDetails, label: string) => { const v = clean(input[field]); if (!v) errors.push({ field, message: `Please fill in ${label}.` }); return v.slice(0, 200); };
    const legalName = need("legalName", "the church's legal name");
    const address1 = need("address1", "the street address");
    const city = need("city", "the city");
    const stateRaw = need("state", "the state");
    const state = TelnyxNumberHelper.stateName(stateRaw);
    if (stateRaw && !state) errors.push({ field: "state", message: "Please type the state's name, for example Illinois." });
    const zip = need("zip", "the ZIP code");
    if (zip && !/^\d{5}(-\d{4})?$/.test(zip)) errors.push({ field: "zip", message: "The ZIP code should be 5 digits." });
    let website = need("website", "the church's website");
    if (website && !/^https?:\/\//i.test(website)) website = "https://" + website;
    if (website && !/^https?:\/\/[^\s/]+\.[^\s/]+/i.test(website)) errors.push({ field: "website", message: "That doesn't look like a website address." });
    const contactFirstName = need("contactFirstName", "the contact person's first name");
    const contactLastName = need("contactLastName", "the contact person's last name");
    const contactEmail = need("contactEmail", "the contact person's email");
    if (contactEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(contactEmail)) errors.push({ field: "contactEmail", message: "That doesn't look like an email address." });
    const phoneRaw = need("contactPhone", "the contact person's mobile phone");
    const phoneDigits = digits(phoneRaw).replace(/^1(?=\d{10}$)/, "");
    if (phoneRaw && phoneDigits.length !== 10) errors.push({ field: "contactPhone", message: "The phone number should have 10 digits." });
    const einRaw = clean(input.ein);
    let ein = digits(einRaw);
    if (previous?.ein && einRaw === TelnyxNumberHelper.maskEin(previous.ein)) ein = previous.ein;
    if (!einRaw) errors.push({ field: "ein", message: "Please fill in the church's tax number (EIN)." });
    else if (ein.length !== 9) errors.push({ field: "ein", message: "The tax number (EIN) has 9 digits." });
    const monthlyVolume = VOLUMES.includes(clean(input.monthlyVolume)) ? clean(input.monthlyVolume) : "1,000";
    if (input.promise !== true) errors.push({ field: "promise", message: "Please tick the box: texts may only go to people who asked for them." });
    return { details: { legalName, address1, city, state, zip, website, contactFirstName, contactLastName, contactEmail, contactPhone: phoneDigits, ein, monthlyVolume }, errors };
  }

  // Telnyx's six statuses, as the three the church sees.
  static statusFrom(verificationStatus: string | undefined): "waiting" | "ready" | "needs_fix" {
    const s = (verificationStatus || "").toLowerCase();
    if (s === "verified") return "ready";
    if (s === "rejected" || s === "waiting for customer") return "needs_fix";
    return "waiting";
  }

  static verificationBody(details: TextingNumberDetails, phoneNumber: string, optInUrl: string) {
    return {
      businessName: details.legalName,
      doingBusinessAs: details.legalName,
      corporateWebsite: details.website,
      businessAddr1: details.address1,
      businessCity: details.city,
      businessState: details.state,
      businessZip: details.zip,
      businessContactFirstName: details.contactFirstName,
      businessContactLastName: details.contactLastName,
      businessContactEmail: details.contactEmail,
      businessContactPhone: "+1" + details.contactPhone,
      messageVolume: details.monthlyVolume,
      phoneNumbers: [{ phoneNumber }],
      useCase: "Religious Services",
      useCaseSummary: `${details.legalName} texts its own members and regular attenders about service times, events, volunteer schedules and prayer requests. No marketing to the public.`,
      productionMessageContent: `${details.legalName}: Sunday service is at 10:00 this week, with lunch afterwards. Reply STOP to stop getting texts.`,
      optInWorkflow: "People join in one of three ways: they tick a box in their own profile in the church app, next to the full terms (who texts, what about, up to 8 texts a month, message and data rates may apply, reply HELP for help and STOP to stop); they text START to the church's number; or they tell church staff yes in person or on a signed card, which staff record on the person's record. The church's texting page (linked) shows these terms. Nobody is texted without one of these, and the software refuses to send otherwise. Anyone can reply STOP at any time and is taken off at once.",
      optInWorkflowImageURLs: [{ url: optInUrl || details.website }],
      additionalInformation: "Sent through Flock & Fund, church management software, on the church's behalf. The church is the sender.",
      isvReseller: "Flock & Fund",
      businessRegistrationNumber: details.ein.slice(0, 2) + "-" + details.ein.slice(2),
      businessRegistrationType: "EIN",
      businessRegistrationCountry: "US",
      entityType: "NON_PROFIT",
      optInKeywords: "START",
      helpMessageResponse: `${details.legalName}: for help contact ${details.contactEmail}. Reply STOP to stop getting texts.`
    };
  }

  static errorText(error: unknown): string {
    const e = error as AxiosLikeError;
    const first = e?.response?.data?.errors?.[0];
    if (first) return [first.code, first.title, first.detail].filter(Boolean).join(": ");
    return e?.message || "Telnyx did not answer";
  }

  private static headers(settings: TelnyxSettings) {
    return { Authorization: "Bearer " + settings.apiKey, "Content-Type": "application/json" };
  }

  // Runs whichever steps are still missing on this row. Safe to call again after a failure.
  static async request(settings: TelnyxSettings, row: TextingNumber, details: TextingNumberDetails, inboundUrl: string, save: Saver): Promise<TextingNumber> {
    const headers = TelnyxNumberHelper.headers(settings);
    if (!row.messagingProfileId) {
      const body = { name: `Church ${row.churchId}`, whitelisted_destinations: ["US"], webhook_url: inboundUrl, daily_spend_limit: settings.dailySpendLimit, daily_spend_limit_enabled: true };
      const resp = await axios.post<{ data?: { id?: string } }>(`${settings.apiUrl}/messaging_profiles`, body, { headers });
      row.messagingProfileId = resp.data?.data?.id;
      if (!row.messagingProfileId) throw new Error("Telnyx made no messaging profile");
      await save(row);
    }
    if (!row.phoneNumber) {
      const query = "filter[phone_number_type]=toll_free&filter[country_code]=US&filter[features][]=sms&filter[limit]=1";
      const found = await axios.get<{ data?: { phone_number?: string }[] }>(`${settings.apiUrl}/available_phone_numbers?${query}`, { headers });
      const phoneNumber = found.data?.data?.[0]?.phone_number;
      if (!phoneNumber) throw new Error("Telnyx has no toll-free number free right now");
      const order = await axios.post<{ data?: { id?: string } }>(`${settings.apiUrl}/number_orders`, { phone_numbers: [{ phone_number: phoneNumber }], messaging_profile_id: row.messagingProfileId, customer_reference: row.churchId }, { headers });
      row.phoneNumber = phoneNumber;
      row.numberOrderId = order.data?.data?.id;
      await save(row);
    }
    const body = TelnyxNumberHelper.verificationBody(details, row.phoneNumber, settings.optInUrl);
    if (!row.verificationId) {
      const resp = await axios.post<{ id?: string; verificationStatus?: string }>(`${settings.apiUrl}/messaging_tollfree/verification/requests`, body, { headers });
      row.verificationId = resp.data?.id;
      if (!row.verificationId) throw new Error("Telnyx took no verification request");
    } else {
      // The carriers asked for a correction: the same request is sent again with the new details, and the church keeps its number.
      await axios.patch(`${settings.apiUrl}/messaging_tollfree/verification/requests/${row.verificationId}`, body, { headers });
    }
    row.status = "waiting";
    row.reason = null;
    row.requestedAt = new Date();
    row.checkedAt = new Date();
    await save(row);
    return row;
  }

  // Asks Telnyx where the verification stands.
  static async refresh(settings: TelnyxSettings, row: TextingNumber, save: Saver): Promise<TextingNumber> {
    if (!row.verificationId) return row;
    const resp = await axios.get<{ verificationStatus?: string; reason?: string }>(`${settings.apiUrl}/messaging_tollfree/verification/requests/${row.verificationId}`, { headers: TelnyxNumberHelper.headers(settings) });
    row.status = TelnyxNumberHelper.statusFrom(resp.data?.verificationStatus);
    row.reason = row.status === "needs_fix" ? (resp.data?.reason || "").slice(0, 1000) || null : null;
    row.checkedAt = new Date();
    await save(row);
    return row;
  }
}
