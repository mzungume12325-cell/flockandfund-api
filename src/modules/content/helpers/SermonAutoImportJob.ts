import type { Sermon, Setting } from "../models/index.js";
import { AUTO_IMPORT_KEY, AutoImportConfig, importForChurch, isImportTurn, parseConfig } from "./YouTubeAutoImport.js";

// Runs the YouTube sermon import for one church or for all of them, and keeps the outcome on the
// church's setting (lastRun, lastAdded, lastError) so the staff screen can say what happened.

/** The two stores the import touches; the content module's repos satisfy it. */
export interface Repos {
  sermon: { loadExistingVideoIds(churchId: string, ids: string[]): Promise<string[]>; save(sermon: Sermon): Promise<unknown> };
  setting: { loadAllByKeyName(keyName: string): Promise<Setting[]>; save(setting: Setting): Promise<unknown> };
}

export interface ChurchRun { churchId: string; added: number; error?: string }

const storeFor = (repos: Repos) => ({
  existingVideoIds: (churchId: string, ids: string[]) => repos.sermon.loadExistingVideoIds(churchId, ids),
  saveSermon: (sermon: Sermon) => repos.sermon.save(sermon)
});

export async function runForSetting(repos: Repos, row: Setting, apiKey: string, now = new Date()): Promise<ChurchRun> {
  const config = parseConfig(row.value);
  if (!config) return { churchId: row.churchId, added: 0, error: "not set up" };
  let result: ChurchRun;
  try {
    const added = await importForChurch(row.churchId, config, storeFor(repos), apiKey);
    result = { churchId: row.churchId, added: added.length };
  } catch (err) {
    // A YouTube answer never carries the key back, but keep the log line short and plain.
    const message = err instanceof Error ? err.message : String(err);
    result = { churchId: row.churchId, added: 0, error: message.slice(0, 200) };
  }
  const next: AutoImportConfig = { ...config, lastRun: now.toISOString(), lastAdded: result.added, lastError: result.error || undefined };
  await repos.setting.save({ ...row, value: JSON.stringify(next) });
  return result;
}

/** From the 30-minute timer: every church that switched it on, on the three-hourly turn only. */
export async function runAll(repos: Repos, apiKey: string, now = new Date()): Promise<ChurchRun[]> {
  if (!apiKey || !isImportTurn(now)) return [];
  const rows = await repos.setting.loadAllByKeyName(AUTO_IMPORT_KEY);
  const results: ChurchRun[] = [];
  for (const row of rows) results.push(await runForSetting(repos, row, apiKey, now));
  const added = results.reduce((n, r) => n + r.added, 0);
  const failed = results.filter((r) => r.error).length;
  if (results.length) console.warn(`[sermons] YouTube import: ${results.length} church(es), ${added} new sermon(s), ${failed} problem(s)`);
  return results;
}
