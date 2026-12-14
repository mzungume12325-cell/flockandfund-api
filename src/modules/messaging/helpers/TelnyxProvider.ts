import axios from "axios";
import { registerProvider, type ITextingProvider, type ListsResult, type ProviderCapabilities, type SubscriberResult, type TextingProviderConfig, type TextingSendResult } from "@churchapps/texting";

const DEFAULT_BASE_URL = "https://api.telnyx.com/v2";

type TelnyxError = { code?: string; title?: string; detail?: string };
type TelnyxErrorBody = { errors?: TelnyxError[] };
type TelnyxSendBody = { data?: { id?: string } };
type AxiosLikeError = { response?: { data?: unknown }; message?: string };

// Telnyx (flock-and-fund): the church's own Telnyx API key in apiKey and its Telnyx number in fromNumber. apiSecret is not used.
export class TelnyxProvider implements ITextingProvider {
  readonly name = "Telnyx";
  readonly capabilities: ProviderCapabilities = { addSubscriber: false, getLists: false };

  // E.164: a bare 10-digit number is taken as US (+1); anything else keeps its own country code.
  static normalizeNumber(phone: string): string {
    const digits = (phone || "").replace(/\D/g, "");
    return !(phone || "").trim().startsWith("+") && digits.length === 10 ? "+1" + digits : "+" + digits;
  }

  // Telnyx answers failures with { errors: [{ code, title, detail }] }.
  static errorText(data: unknown): string {
    if (!data) return "";
    if (typeof data === "string") return data;
    const first = (data as TelnyxErrorBody).errors?.[0];
    if (first) return [first.code, first.title, first.detail].filter(Boolean).join(": ");
    return JSON.stringify(data);
  }

  private baseUrl(config: TextingProviderConfig) {
    return config.baseUrl || DEFAULT_BASE_URL;
  }

  private headers(config: TextingProviderConfig) {
    return { Authorization: "Bearer " + config.apiKey, "Content-Type": "application/json" };
  }

  async sendMessage(config: TextingProviderConfig, to: string, message: string): Promise<TextingSendResult> {
    if (!config.apiKey || !config.fromNumber) return { success: false, error: "Telnyx needs an API key and a from number" };
    const body = { from: TelnyxProvider.normalizeNumber(config.fromNumber), to: TelnyxProvider.normalizeNumber(to), text: message };
    try {
      const response = await axios.post<TelnyxSendBody>(`${this.baseUrl(config)}/messages`, body, { headers: this.headers(config) });
      return { success: true, providerMessageId: response.data?.data?.id };
    } catch (error) {
      const e = error as AxiosLikeError;
      return { success: false, error: TelnyxProvider.errorText(e.response?.data) || e.message || "Telnyx request failed" };
    }
  }

  // Telnyx has no bulk endpoint, so each recipient is its own request.
  async sendBulk(config: TextingProviderConfig, recipients: string[], message: string): Promise<TextingSendResult[]> {
    const results: TextingSendResult[] = [];
    for (const to of recipients) results.push(await this.sendMessage(config, to, message));
    return results;
  }

  async validateCredentials(config: TextingProviderConfig): Promise<boolean> {
    if (!config.apiKey || !config.fromNumber) return false;
    try {
      const response = await axios.get(`${this.baseUrl(config)}/messaging_profiles?page[size]=1`, { headers: this.headers(config) });
      return response.status === 200;
    } catch {
      return false;
    }
  }

  async addSubscriber(): Promise<SubscriberResult> {
    return { success: false, error: "Telnyx does not support subscriber management" };
  }

  async getLists(): Promise<ListsResult> {
    return { success: false, error: "Telnyx does not support lists" };
  }
}

// The provider list lives in @churchapps/texting; adding ours here keeps that package untouched.
export const registerTelnyx = () => registerProvider("telnyx", new TelnyxProvider());
