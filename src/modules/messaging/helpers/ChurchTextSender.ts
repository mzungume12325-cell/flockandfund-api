import { getProvider } from "@churchapps/texting";
import { RepoManager } from "../../../shared/infrastructure/RepoManager.js";
import { TextingConfigHelper } from "./TextingConfigHelper.js";
import type { Repos } from "../repositories/Repos.js";

// Flock & Fund: one system text from the church's own texting set-up (sign-in codes, invites).
// Other modules use this instead of reaching into the messaging repos themselves.
export class ChurchTextSender {
  private static async config(churchId: string) {
    const repos = await RepoManager.getRepos<Repos>("messaging");
    return TextingConfigHelper.load(repos.textingProvider, churchId);
  }

  /** True when the church can send a text right now (a provider switched on, or an approved Flock & Fund number). */
  static async available(churchId: string): Promise<boolean> {
    try {
      return !!(await ChurchTextSender.config(churchId));
    } catch {
      return false;
    }
  }

  static async send(churchId: string, to: string, text: string): Promise<{ success: boolean; error?: string }> {
    const config = await ChurchTextSender.config(churchId);
    if (!config) return { success: false, error: "Texting is not set up for this church" };
    const result = await getProvider(config.providerName).sendMessage(config, to, text.slice(0, 1600));
    return { success: !!result.success, error: result.error };
  }

  /** The staff invite: the church's name and a link to sign in with this phone number. */
  static inviteText(firstName: string, churchName: string, url: string): string {
    const hi = firstName ? `Hi ${firstName}, ` : "";
    return `${hi}${churchName || "your church"} added you to its app. Open ${url} and sign in with this phone number, no password needed. Reply STOP to opt out.`;
  }
}
