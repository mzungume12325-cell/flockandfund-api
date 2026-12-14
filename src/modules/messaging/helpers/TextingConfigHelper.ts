import { EncryptionHelper } from "@churchapps/apihelper";
import { Environment } from "../../../shared/helpers/Environment.js";
import { TextingProviderRepo } from "../repositories/index.js";

export interface LoadedTextingConfig {
  providerName: string;
  churchId: string;
  apiKey: string;
  apiSecret: string;
  fromNumber?: string;
  baseUrl?: string;
}

export class TextingConfigHelper {
  // MinistryStuff is first-party: churches store no credentials; the service key + url come from our environment.
  static async load(textingProviderRepo: Pick<TextingProviderRepo, "loadByChurchId" | "convertAllToModel">, churchId: string): Promise<LoadedTextingConfig | null> {
    const rows = await textingProviderRepo.loadByChurchId(churchId);
    const list = textingProviderRepo.convertAllToModel(rows);
    if (!list.length) return null;
    const p = list[0];
    if (!p.enabled) return null;

    if (p.provider?.toLowerCase() === "ministrystuff") {
      return {
        providerName: p.provider,
        churchId,
        apiKey: "",
        apiSecret: Environment.ministryStuffServiceKey,
        baseUrl: Environment.ministryStuffApi
      };
    }

    // Telnyx (flock-and-fund) is our own provider class; it joins the @churchapps/texting list the first time a church that uses it is loaded.
    if (p.provider?.toLowerCase() === "telnyx") {
      const { registerTelnyx } = await import("./TelnyxProvider.js");
      registerTelnyx();
      // No key of its own: the church texts from a number we hold for it. Our key is used only with that number, and only once the carriers have approved it,
      // so saving "Telnyx" with an empty key and somebody else's number sends nothing.
      if (!p.apiKey) {
        if (!Environment.telnyxApiKey) return null;
        const { TextingNumberRepo } = await import("../repositories/TextingNumberRepo.js");
        const held = await new TextingNumberRepo().loadByChurchId(churchId);
        if (!held || held.status !== "ready" || !held.phoneNumber) return null;
        return { providerName: p.provider, churchId, apiKey: Environment.telnyxApiKey, apiSecret: "", fromNumber: held.phoneNumber, baseUrl: Environment.telnyxApiUrl };
      }
    }

    return {
      providerName: p.provider,
      churchId,
      apiKey: p.apiKey ? EncryptionHelper.decrypt(p.apiKey) : "",
      apiSecret: p.apiSecret ? EncryptionHelper.decrypt(p.apiSecret) : "",
      fromNumber: p.fromNumber
    };
  }
}
