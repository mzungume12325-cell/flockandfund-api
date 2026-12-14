import axios from "axios";
import { Sermon } from "../models/index.js";

// Flock & Fund: a church's new YouTube videos become sermons in the app without anyone importing them.
// B1 had settings for this, but the job that read them ran on ChurchApps' own servers; this one runs in
// our Api (every three hours, from the 30-minute timer) and when staff save or press "Check now".
//
// One setting per church, key `youtubeAutoImport`, value JSON: { channelId, playlistId, since, lastRun?, lastAdded? }.
// Quota: two YouTube calls of one unit each per church per run (uploads list, then video details), out of
// the free 10,000 a day.

export const AUTO_IMPORT_KEY = "youtubeAutoImport";
/** On switching on, bring in the last two weeks too, so last Sunday's sermon shows up straight away. */
export const LOOK_BACK_DAYS = 14;
/** Shorts, trailers and clips are not sermons. */
export const MIN_SECONDS = 120;
const RECENT = 15;

export interface AutoImportConfig {
  channelId: string;
  channelTitle?: string;
  playlistId: string;
  since: string;
  lastRun?: string;
  lastAdded?: number;
  lastError?: string;
}

export interface AutoImportStore {
  existingVideoIds(churchId: string, videoIds: string[]): Promise<string[]>;
  saveSermon(sermon: Sermon): Promise<unknown>;
}

type HttpGet = <T>(url: string) => Promise<{ data: T }>;
const defaultGet: HttpGet = (url) => axios.get(url, { timeout: 15000 });

interface PlaylistItemsResponse { items?: { contentDetails?: { videoId?: string } }[] }
interface VideoItem {
  id: string;
  snippet: { title: string; description: string; publishedAt: string; liveBroadcastContent?: string; thumbnails?: { maxres?: { url?: string }; high?: { url?: string } } };
  contentDetails: { duration: string };
}
interface VideosResponse { items?: VideoItem[] }
interface ChannelsResponse { items?: { id: string; snippet?: { title?: string } }[] }

export class YouTubeSetupError extends Error {}

export const parseIsoDuration = (iso: string): number => {
  const m = /^P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/.exec(iso || "");
  if (!m) return 0;
  const [, d, h, min, s] = m.map((v) => Number(v || 0));
  return d * 86400 + h * 3600 + min * 60 + s;
};

/** A channel's uploads list has the channel id with UC swapped for UU. */
export const uploadsPlaylistId = (channelId: string) => (/^UC[\w-]{22}$/.test(channelId) ? "UU" + channelId.substring(2) : "");

/**
 * What staff paste: a channel link (youtube.com/channel/UC…), a handle (@name or youtube.com/@name) or the id.
 * Returns the UC… id and the channel's name, or throws YouTubeSetupError with a message staff can act on.
 */
export async function resolveChannel(input: string, apiKey: string, get: HttpGet = defaultGet): Promise<{ id: string; title: string }> {
  if (!apiKey) throw new YouTubeSetupError("YouTube is not set up on this server yet.");
  const text = (input || "").trim();
  const idMatch = /(UC[\w-]{22})/.exec(text);
  const handleMatch = /(?:^|youtube\.com\/)(@[\w.-]{3,})/i.exec(text);
  let query = "";
  if (idMatch) query = "id=" + encodeURIComponent(idMatch[1]);
  else if (handleMatch) query = "forHandle=" + encodeURIComponent(handleMatch[1]);
  else throw new YouTubeSetupError("Paste the channel's link, its @handle, or its id (it starts with UC).");
  const json = (await get<ChannelsResponse>(`https://www.googleapis.com/youtube/v3/channels?part=snippet&${query}&key=${encodeURIComponent(apiKey)}`)).data;
  const found = json.items?.[0];
  if (!found) throw new YouTubeSetupError("No YouTube channel was found for that.");
  return { id: found.id, title: found.snippet?.title || "" };
}

/** The channel's newest finished videos, newest first, already shaped as sermons. */
export async function recentVideos(churchId: string, channelId: string, apiKey: string, get: HttpGet = defaultGet): Promise<Sermon[]> {
  const uploads = uploadsPlaylistId(channelId);
  if (!uploads) return [];
  const key = encodeURIComponent(apiKey);
  const list = (await get<PlaylistItemsResponse>(`https://www.googleapis.com/youtube/v3/playlistItems?part=contentDetails&maxResults=${RECENT}&playlistId=${uploads}&key=${key}`)).data;
  const ids = (list.items || []).map((i) => i.contentDetails?.videoId).filter((id): id is string => !!id);
  if (ids.length === 0) return [];
  const details = (await get<VideosResponse>(`https://www.googleapis.com/youtube/v3/videos?part=snippet,contentDetails&id=${ids.join(",")}&key=${key}`)).data;
  return (details.items || [])
    // A stream still to come or still live has no finished recording yet; it comes in on a later run.
    .filter((v) => (v.snippet.liveBroadcastContent || "none") === "none")
    .map((v) => ({ v, seconds: parseIsoDuration(v.contentDetails.duration) }))
    .filter(({ seconds }) => seconds >= MIN_SECONDS)
    .map(({ v, seconds }) => ({
      churchId,
      playlistId: "",
      videoType: "youtube",
      videoData: v.id,
      videoUrl: "https://www.youtube.com/embed/" + v.id + "?autoplay=1&controls=0&showinfo=0&rel=0&modestbranding=1&disablekb=1",
      title: v.snippet.title,
      description: v.snippet.description,
      publishDate: new Date(v.snippet.publishedAt),
      thumbnail: v.snippet.thumbnails?.maxres?.url || v.snippet.thumbnails?.high?.url || "",
      duration: seconds,
      permanentUrl: false
    }))
    .sort((a, b) => b.publishDate.getTime() - a.publishDate.getTime());
}

/** Adds the channel's new videos (published on or after `since`, not saved before) to the church's sermons. */
export async function importForChurch(churchId: string, config: AutoImportConfig, store: AutoImportStore, apiKey: string, get: HttpGet = defaultGet): Promise<Sermon[]> {
  const since = new Date(config.since).getTime() || 0;
  const videos = (await recentVideos(churchId, config.channelId, apiKey, get)).filter((s) => s.publishDate.getTime() >= since);
  if (videos.length === 0) return [];
  const already = new Set(await store.existingVideoIds(churchId, videos.map((s) => s.videoData)));
  const added: Sermon[] = [];
  // Oldest first, so the newest sermon is also the newest row.
  for (const sermon of videos.filter((s) => !already.has(s.videoData)).reverse()) {
    sermon.playlistId = config.playlistId || "";
    await store.saveSermon(sermon);
    added.push(sermon);
  }
  return added;
}

/** Runs only on the 30-minute timer's turn at the top of every third hour (UTC), so about eight times a day. */
export const isImportTurn = (now: Date) => now.getUTCHours() % 3 === 0 && now.getUTCMinutes() < 30;

export const parseConfig = (value: string | undefined | null): AutoImportConfig | null => {
  if (!value) return null;
  try {
    const c = JSON.parse(value) as AutoImportConfig;
    return c && typeof c.channelId === "string" && c.channelId ? c : null;
  } catch {
    return null;
  }
};
