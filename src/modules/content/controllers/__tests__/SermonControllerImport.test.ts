import "reflect-metadata";
import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import type express from "express";
import type { Sermon } from "../../models/index.js";
import { assertCalledWith } from "../../../../__tests__/assertHelpers.js";

mock.module("../ContentBaseController.js", { exports: { ContentBaseController: class { json(obj: unknown, status: number) { return { obj, status }; } } } });
const getVideosFromChannel = mock.fn(async (_churchId: string, _channelId: string): Promise<Sermon[]> => []);
mock.module("../../helpers/index.js", {
  exports: {
    YouTubeHelper: { getVideosFromChannel: (...a: [string, string]) => getVideosFromChannel(...a) },
    VimeoHelper: { getVideosFromChannel: (...a: [string, string]) => getVideosFromChannel(...a) },
    OpenAiHelper: {},
    Environment: {}
  }
});
// EnvironmentBase: the Jest factory left it undefined; ESM needs the name to exist.
mock.module("@churchapps/apihelper", { exports: { FileStorageHelper: {}, EnvironmentBase: undefined } });
mock.module("../../helpers/PersonFileStorage.js", { exports: { PersonFileStorage: {} } });
mock.module("../../helpers/AnonymousRateLimiter.js", { exports: { AnonymousRateLimiter: { consume: mock.fn(async () => true), ipBucket: mock.fn() } } });
mock.module("../../../../shared/helpers/Permissions.js", { exports: { Permissions: { streamingServices: { edit: "streamingEdit" } } } });
mock.module("../../../../shared/modules/index.js", { exports: { getMembershipModuleGateway: () => ({}) } });
class YouTubeSetupError extends Error {}
const resolveChannel = mock.fn(async (input: string, _key: string) => {
  if (input === "@nobody") throw new YouTubeSetupError("No YouTube channel was found for that.");
  return { id: "UC" + "a".repeat(22), title: "Grace Church" };
});
const runForSetting = mock.fn(async (_repos: unknown, row: { churchId: string }, _key: string) => ({ churchId: row.churchId, added: 2 }));
mock.module("../../helpers/YouTubeAutoImport.js", {
  exports: {
    AUTO_IMPORT_KEY: "youtubeAutoImport",
    LOOK_BACK_DAYS: 14,
    YouTubeSetupError,
    resolveChannel: (...a: [string, string]) => resolveChannel(...a),
    parseConfig: (v?: string) => { try { return v ? JSON.parse(v) : null; } catch { return null; } }
  }
});
mock.module("../../helpers/SermonAutoImportJob.js", { exports: { runForSetting: (...a: [unknown, { churchId: string }, string]) => runForSetting(...a) } });

const { SermonController } = await import("../SermonController.js");

type JsonResult = { obj: unknown; status: number };
type TestUser = { churchId: string; checkAccess: (p: string) => boolean };
const req = {} as express.Request;
const res = {} as express.Response;

type Row = { id?: string; churchId: string; keyName: string; value: string; public?: string };
function makeController(access: string[], settings: Row[] = [], playlists: string[] = ["PL1"]) {
  const controller = new SermonController();
  Object.assign(controller, {
    repos: {
      setting: {
        loadByKeyNames: async (churchId: string, keys: string[]) => settings.filter((r) => r.churchId === churchId && keys.includes(r.keyName)),
        save: async (r: Row) => { if (!r.id) r.id = "S" + (settings.length + 1); const i = settings.findIndex((x) => x.id === r.id); if (i >= 0) settings[i] = r; else settings.push(r); return r; },
        delete: async (_c: string, id: string) => { const i = settings.findIndex((x) => x.id === id); if (i >= 0) settings.splice(i, 1); }
      },
      playlist: { load: async (_c: string, id: string) => (playlists.includes(id) ? { id } : undefined) }
    },
    actionWrapper: (_req: express.Request, _res: express.Response, action: (a: TestUser) => unknown) => action({ churchId: "c1", checkAccess: (p: string) => access.includes(p) }),
    json: (obj: unknown, status: number) => ({ obj, status })
  });
  return controller;
}

describe("SermonController channel import", () => {
  beforeEach(() => getVideosFromChannel.mock.resetCalls());

  it("requires streamingServices.edit", async () => {
    const yt = (await makeController([]).youtubeImport("UC1", req, res)) as JsonResult;
    const vm = (await makeController([]).vimeoImport("chan", req, res)) as JsonResult;
    assert.equal(yt.status, 401);
    assert.equal(vm.status, 401);
    assert.equal(getVideosFromChannel.mock.callCount(), 0);
  });

  it("imports for staff with streamingServices.edit", async () => {
    await makeController(["streamingEdit"]).youtubeImport("UC1", req, res);
    assertCalledWith(getVideosFromChannel, "c1", "UC1");
  });
});

describe("SermonController YouTube auto-import", () => {
  beforeEach(() => { resolveChannel.mock.resetCalls(); runForSetting.mock.resetCalls(); });
  const post = (body: object) => ({ body } as unknown as express.Request);

  it("is staff-only", async () => {
    const c = makeController([]);
    assert.equal(((await c.getYoutubeAutoImport(req, res)) as JsonResult).status, 401);
    assert.equal(((await c.saveYoutubeAutoImport(post({ channel: "@grace" }) as never, res)) as JsonResult).status, 401);
    assert.equal(((await c.runYoutubeAutoImport(req, res)) as JsonResult).status, 401);
    assert.equal(runForSetting.mock.callCount(), 0);
  });

  it("switches on: finds the channel, saves it with a two-week look-back and runs once", async () => {
    const settings: Row[] = [];
    const out = (await makeController(["streamingEdit"], settings).saveYoutubeAutoImport(post({ channel: "@grace", playlistId: "PL1" }) as never, res)) as { config: { channelId: string; playlistId: string; since: string }; added: number };
    assert.equal(settings.length, 1);
    assert.equal(settings[0].keyName, "youtubeAutoImport");
    assert.equal(settings[0].public, "0");
    assert.equal(out.config.channelId, "UC" + "a".repeat(22));
    assert.equal(out.config.playlistId, "PL1");
    const days = (Date.now() - new Date(out.config.since).getTime()) / 86400000;
    assert.ok(days > 13.9 && days < 14.1, String(days));
    assert.equal(out.added, 2);
    assert.equal(runForSetting.mock.callCount(), 1);
  });

  it("keeps the start date when the same channel is saved again", async () => {
    const settings: Row[] = [{ id: "S1", churchId: "c1", keyName: "youtubeAutoImport", value: JSON.stringify({ channelId: "UC" + "a".repeat(22), playlistId: "", since: "2026-01-01T00:00:00.000Z" }) }];
    const out = (await makeController(["streamingEdit"], settings).saveYoutubeAutoImport(post({ channel: "@grace", playlistId: "" }) as never, res)) as { config: { since: string } };
    assert.equal(out.config.since, "2026-01-01T00:00:00.000Z");
    assert.equal(settings.length, 1);
  });

  it("says plainly when the channel or playlist is wrong, and saves nothing", async () => {
    const settings: Row[] = [];
    const bad = (await makeController(["streamingEdit"], settings).saveYoutubeAutoImport(post({ channel: "@nobody" }) as never, res)) as JsonResult;
    assert.equal(bad.status, 400);
    assert.deepEqual(bad.obj, { error: "No YouTube channel was found for that." });
    const noList = (await makeController(["streamingEdit"], settings).saveYoutubeAutoImport(post({ channel: "@grace", playlistId: "nope" }) as never, res)) as JsonResult;
    assert.equal(noList.status, 400);
    assert.equal(settings.length, 0);
  });

  it("switches off", async () => {
    const settings: Row[] = [{ id: "S1", churchId: "c1", keyName: "youtubeAutoImport", value: "{}" }];
    await makeController(["streamingEdit"], settings).saveYoutubeAutoImport(post({ enabled: false }) as never, res);
    assert.equal(settings.length, 0);
  });

  it("Check now needs it switched on", async () => {
    const out = (await makeController(["streamingEdit"], []).runYoutubeAutoImport(req, res)) as JsonResult;
    assert.equal(out.status, 400);
  });
});
