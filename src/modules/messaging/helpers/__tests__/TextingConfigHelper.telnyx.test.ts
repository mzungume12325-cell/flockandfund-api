import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";

const env = { telnyxApiKey: "KEY_ours", telnyxApiUrl: "https://telnyx.test/v2", ministryStuffServiceKey: "", ministryStuffApi: "" };
let held: { status: string; phoneNumber?: string } | null = null;
mock.module("../../../../shared/helpers/Environment.js", { exports: { Environment: env } });
mock.module("@churchapps/apihelper", { exports: { EncryptionHelper: { decrypt: (x: string) => "plain:" + x } } });
mock.module("../../repositories/TextingNumberRepo.js", { exports: { TextingNumberRepo: class { async loadByChurchId() { return held; } } } });
mock.module("../../repositories/index.js", { exports: {} });
mock.module("../TelnyxProvider.js", { exports: { registerTelnyx: () => undefined } });

const { TextingConfigHelper } = await import("../TextingConfigHelper.js");
type Row = { provider: string; apiKey?: string; fromNumber?: string; enabled: boolean };
const repo = (row: Row) => ({ loadByChurchId: async () => [row], convertAllToModel: (rows: Row[]) => rows }) as unknown as Parameters<typeof TextingConfigHelper.load>[0];

describe("TextingConfigHelper with a number we hold for the church", () => {
  beforeEach(() => { env.telnyxApiKey = "KEY_ours"; held = { status: "ready", phoneNumber: "+18335550142" }; });

  it("sends with our key from the church's approved number", async () => {
    const config = await TextingConfigHelper.load(repo({ provider: "Telnyx", apiKey: "", fromNumber: "+18335550142", enabled: true }), "CH1");
    assert.deepEqual(config, { providerName: "Telnyx", churchId: "CH1", apiKey: "KEY_ours", apiSecret: "", fromNumber: "+18335550142", baseUrl: "https://telnyx.test/v2" });
  });

  it("ignores a typed-in number: our key only ever sends from the number on record", async () => {
    const config = await TextingConfigHelper.load(repo({ provider: "Telnyx", apiKey: "", fromNumber: "+18005559999", enabled: true }), "CH1");
    assert.equal(config?.fromNumber, "+18335550142");
  });

  it("sends nothing while the number is waiting, needs a correction, or does not exist", async () => {
    for (const h of [{ status: "waiting", phoneNumber: "+18335550142" }, { status: "needs_fix", phoneNumber: "+18335550142" }, null]) {
      held = h;
      assert.equal(await TextingConfigHelper.load(repo({ provider: "Telnyx", apiKey: "", fromNumber: "+18335550142", enabled: true }), "CH1"), null);
    }
  });

  it("sends nothing when our key is not set (the feature is off)", async () => {
    env.telnyxApiKey = "";
    assert.equal(await TextingConfigHelper.load(repo({ provider: "Telnyx", apiKey: "", fromNumber: "+18335550142", enabled: true }), "CH1"), null);
  });

  it("leaves a church with its own Telnyx key alone", async () => {
    const config = await TextingConfigHelper.load(repo({ provider: "Telnyx", apiKey: "enc", fromNumber: "+18445550100", enabled: true }), "CH1");
    assert.equal(config?.apiKey, "plain:enc");
    assert.equal(config?.fromNumber, "+18445550100");
    assert.equal(config?.baseUrl, undefined);
  });
});
