import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import type { Sermon, Setting } from "../../models/index.js";

mock.module("axios", { exports: { default: { get: mock.fn() } } });

const yt = await import("../YouTubeAutoImport.js");
const job = await import("../SermonAutoImportJob.js");

const CHANNEL = "UC" + "a".repeat(22);

// A pretend YouTube: an uploads list and the details of each video.
type FakeVideo = { id: string; title?: string; publishedAt: string; duration: string; live?: string };
function fakeYouTube(videos: FakeVideo[], channels: { id: string; title: string; handle?: string }[] = []) {
  const urls: string[] = [];
  const get = async <T>(url: string): Promise<{ data: T }> => {
    urls.push(url);
    const u = new URL(url);
    if (u.pathname.endsWith("/playlistItems")) {
      assert.equal(u.searchParams.get("playlistId"), "UU" + CHANNEL.substring(2));
      return { data: { items: videos.map((v) => ({ contentDetails: { videoId: v.id } })) } as T };
    }
    if (u.pathname.endsWith("/videos")) {
      const ids = (u.searchParams.get("id") || "").split(",");
      return {
        data: {
          items: videos.filter((v) => ids.includes(v.id)).map((v) => ({
            id: v.id,
            snippet: { title: v.title || v.id, description: "", publishedAt: v.publishedAt, liveBroadcastContent: v.live || "none", thumbnails: { high: { url: "https://i.ytimg.com/" + v.id } } },
            contentDetails: { duration: v.duration }
          }))
        } as T
      };
    }
    if (u.pathname.endsWith("/channels")) {
      const id = u.searchParams.get("id");
      const handle = u.searchParams.get("forHandle");
      const found = channels.filter((c) => c.id === id || (handle && c.handle === handle));
      return { data: { items: found.map((c) => ({ id: c.id, snippet: { title: c.title } })) } as T };
    }
    throw new Error("unexpected " + url);
  };
  return { get, urls };
}

function memoryStore(existing: string[] = []) {
  const saved: Sermon[] = [];
  return {
    saved,
    existingVideoIds: async (_c: string, ids: string[]) => ids.filter((id) => existing.includes(id) || saved.some((s) => s.videoData === id)),
    saveSermon: async (s: Sermon) => { saved.push(s); return s; }
  };
}

const videos: FakeVideo[] = [
  { id: "sunday2", title: "Sunday, part 2", publishedAt: "2026-12-13T16:00:00Z", duration: "PT48M12S" },
  { id: "short1", publishedAt: "2026-12-12T16:00:00Z", duration: "PT45S" },
  { id: "liveNext", publishedAt: "2026-12-20T16:00:00Z", duration: "P0D", live: "upcoming" },
  { id: "sunday1", title: "Sunday, part 1", publishedAt: "2026-12-06T16:00:00Z", duration: "PT1H2M" },
  { id: "old", publishedAt: "2026-10-01T16:00:00Z", duration: "PT40M" }
];

describe("YouTube auto-import", () => {
  it("reads durations and the uploads list id", () => {
    assert.equal(yt.parseIsoDuration("PT1H2M3S"), 3723);
    assert.equal(yt.parseIsoDuration("PT45S"), 45);
    assert.equal(yt.parseIsoDuration("P0D"), 0);
    assert.equal(yt.uploadsPlaylistId(CHANNEL), "UU" + "a".repeat(22));
    assert.equal(yt.uploadsPlaylistId("@grace"), "");
  });

  it("adds new finished sermons since the start date, oldest first, and skips shorts, live and old videos", async () => {
    const { get } = fakeYouTube(videos);
    const store = memoryStore();
    const added = await yt.importForChurch("CHU1", { channelId: CHANNEL, playlistId: "PL1", since: "2026-11-30T00:00:00Z" }, store, "key", get);
    assert.deepEqual(added.map((s) => s.videoData), ["sunday1", "sunday2"]);
    const first = store.saved[0];
    assert.equal(first.playlistId, "PL1");
    assert.equal(first.videoType, "youtube");
    assert.equal(first.duration, 3720);
    assert.equal(first.title, "Sunday, part 1");
    assert.match(first.videoUrl, /youtube\.com\/embed\/sunday1/);
  });

  it("adds nothing the second time", async () => {
    const { get } = fakeYouTube(videos);
    const store = memoryStore();
    const config = { channelId: CHANNEL, playlistId: "", since: "2026-11-30T00:00:00Z" };
    await yt.importForChurch("CHU1", config, store, "key", get);
    const again = await yt.importForChurch("CHU1", config, store, "key", get);
    assert.equal(again.length, 0);
    assert.equal(store.saved.length, 2);
  });

  it("leaves a video the church already has", async () => {
    const { get } = fakeYouTube(videos);
    const store = memoryStore(["sunday2"]);
    const added = await yt.importForChurch("CHU1", { channelId: CHANNEL, playlistId: "", since: "2026-11-30T00:00:00Z" }, store, "key", get);
    assert.deepEqual(added.map((s) => s.videoData), ["sunday1"]);
  });

  it("finds a channel from a link, a handle or the id, and says plainly when it cannot", async () => {
    const { get } = fakeYouTube([], [{ id: CHANNEL, title: "Grace Church", handle: "@gracechurch" }]);
    assert.deepEqual(await yt.resolveChannel("https://www.youtube.com/channel/" + CHANNEL, "key", get), { id: CHANNEL, title: "Grace Church" });
    assert.deepEqual(await yt.resolveChannel("https://youtube.com/@gracechurch", "key", get), { id: CHANNEL, title: "Grace Church" });
    assert.deepEqual(await yt.resolveChannel("@gracechurch", "key", get), { id: CHANNEL, title: "Grace Church" });
    await assert.rejects(yt.resolveChannel("@nobody", "key", get), yt.YouTubeSetupError);
    await assert.rejects(yt.resolveChannel("grace church", "key", get), /link, its @handle, or its id/);
    await assert.rejects(yt.resolveChannel(CHANNEL, "", get), /not set up on this server/);
  });

  it("runs on one timer turn every three hours", () => {
    assert.equal(yt.isImportTurn(new Date("2026-12-14T09:10:00Z")), true);
    assert.equal(yt.isImportTurn(new Date("2026-12-14T09:40:00Z")), false);
    assert.equal(yt.isImportTurn(new Date("2026-12-14T10:10:00Z")), false);
  });

  it("does nothing on the timer without a YouTube key or off its turn", async () => {
    const repos = { sermon: { loadExistingVideoIds: mock.fn(async () => []), save: mock.fn(async () => ({})) }, setting: { loadAllByKeyName: mock.fn(async () => [] as Setting[]), save: mock.fn(async () => ({})) } };
    assert.deepEqual(await job.runAll(repos, "", new Date("2026-12-14T09:10:00Z")), []);
    assert.deepEqual(await job.runAll(repos, "key", new Date("2026-12-14T10:10:00Z")), []);
    assert.equal(repos.setting.loadAllByKeyName.mock.callCount(), 0);
  });

  it("records a failed run on the church's setting instead of stopping the others", async () => {
    const saved: Setting[] = [];
    const repos = {
      sermon: { loadExistingVideoIds: async () => [], save: async () => ({}) },
      setting: { loadAllByKeyName: async () => [] as Setting[], save: async (s: Setting) => { saved.push(s); return s; } }
    };
    // A channel id the uploads list cannot be made from gives no videos rather than an error.
    const row: Setting = { id: "S1", churchId: "CHU1", keyName: "youtubeAutoImport", value: JSON.stringify({ channelId: "bad", playlistId: "", since: "2026-11-30T00:00:00Z" }) };
    const run = await job.runForSetting(repos, row, "key", new Date("2026-12-14T09:00:00Z"));
    assert.deepEqual(run, { churchId: "CHU1", added: 0 });
    const after = JSON.parse(saved[0].value);
    assert.equal(after.lastRun, "2026-12-14T09:00:00.000Z");
    assert.equal(after.lastAdded, 0);
    assert.equal(saved[0].id, "S1");
  });
});
