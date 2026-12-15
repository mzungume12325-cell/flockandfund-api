import Anthropic from "@anthropic-ai/sdk";
import { LedgerError } from "./core/errors.js";
import { churchToday } from "./core/close/monthClose.js";
import { pastChoices, payeeKey } from "./core/bank/suggest.js";
import type { Ctx } from "./AccountingService.js";
import {
  DEFAULT_SMART_MODEL, MAX_PHOTO_BASE64, PHOTO_TYPES, READING_SCHEMA, matchFund, matchPerson, nameParts, parseReading, pretendReading, readerPrompt, smartSwitch,
  type PersonMatch, type PersonRow, type PhotoKind
} from "./SmartRead.js";

// Flock & Fund Smart plan, feature 4: "A photo becomes an entry". The routes behind the Fill from a
// photo button on Record a deposit and Pay a bill. Reading a photo writes nothing: no entry, no gift,
// no payee. The treasurer checks the filled-in form and saves it through the ordinary routes.
// The photo itself is kept (POST /smart/photos) only after the treasurer has saved the entry.
// Photo contents and the API key are never logged.

const fail = (code: string, message: string): never => { throw new LedgerError(code, message); };
const str = (v: unknown) => (typeof v === "string" ? v : "");

/** Reads one photo and returns the reader's raw JSON answer. */
export interface PhotoReader {
  read(input: { kind: PhotoKind; mediaType: string; data: string; width: number; height: number; fileName: string; today: string }): Promise<unknown>;
}

/** Claude reads the photo through structured outputs, so the answer always has the shape READING_SCHEMA describes. */
export function claudeReader(apiKey: string, model: string): PhotoReader {
  const client = new Anthropic({ apiKey, maxRetries: 2, timeout: 90_000 });
  return {
    async read({ kind, mediaType, data, width, height }) {
      const response = await client.beta.messages.create({
        model,
        max_tokens: 16000,
        betas: ["server-side-fallback-2026-07-01"],
        // If the model declines, the API retries on a fallback model inside the same call.
        fallbacks: "default",
        thinking: { type: "adaptive" },
        output_config: { effort: "medium", format: { type: "json_schema", schema: READING_SCHEMA as unknown as Record<string, unknown> } },
        messages: [
          {
            role: "user",
            content: [
              { type: "image", source: { type: "base64", media_type: mediaType as "image/jpeg", data } },
              { type: "text", text: readerPrompt(kind, width, height) }
            ]
          }
        ]
      });
      if (response.stop_reason === "refusal" || response.stop_reason === "max_tokens") return { readable: false, unreadableReason: "" };
      const textOut = response.content.map((b) => (b.type === "text" ? b.text : "")).join("");
      try { return JSON.parse(textOut); } catch { return null; }
    }
  };
}

const pretendReader: PhotoReader = { read: async ({ kind, fileName, today, height }) => pretendReading(kind, fileName, today, height) };

let readerOverride: PhotoReader | null = null;
/** Tests hand in their own reader. */
export function setPhotoReaderForTests(reader: PhotoReader | null) { readerOverride = reader; }

function readerFor(churchId: string): PhotoReader {
  const s = smartSwitch(churchId);
  if (!s.on) fail("SMART_OFF", "fill from a photo is part of the Smart plan, which this church hasn't switched on");
  if (readerOverride) return readerOverride;
  if (s.pretend) return pretendReader;
  return claudeReader(process.env.ANTHROPIC_API_KEY as string, process.env.SMART_MODEL || DEFAULT_SMART_MODEL);
}

export const smartStatus = (ctx: Ctx) => { const on = smartSwitch(ctx.churchId).on; return Promise.resolve({ photoEntry: on, bookkeeper: on }); };

/** A photo in a request body, checked: an image of a kind the reader takes, base64, under the size limit. */
export function checkImage(v: unknown): { mediaType: string; data: string; width: number; height: number } {
  const o = v && typeof v === "object" ? (v as Record<string, unknown>) : {};
  const mediaType = str(o.mediaType);
  const data = str(o.data);
  const width = Number(o.width);
  const height = Number(o.height);
  if (!PHOTO_TYPES.includes(mediaType)) fail("NOT_A_PHOTO", "that file isn't a photo. Use a JPG or PNG picture");
  if (!data || data.length > MAX_PHOTO_BASE64) fail("PHOTO_TOO_BIG", "that photo is too big to send. Take it again a little further away");
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(data.slice(0, 2000)) || data.length % 4 !== 0) fail("NOT_A_PHOTO", "that file isn't a photo. Use a JPG or PNG picture");
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 32 || height < 32 || width > 8000 || height > 8000) fail("NOT_A_PHOTO", "that photo's size didn't come through. Try it again");
  return { mediaType, data, width, height };
}

async function loadPeople(ctx: Ctx, names: string[]): Promise<PersonRow[]> {
  const lasts = [...new Set(names.map((n) => nameParts(n)?.last).filter((l): l is string => !!l && l.length >= 2))];
  if (!lasts.length || !ctx.membership) return [];
  const rows = await ctx.membership.selectFrom("people").select(["id", "firstName", "lastName", "nickName", "displayName", "removed"])
    .where("churchId", "=", ctx.churchId).where("lastName", "in", lasts).limit(500).execute();
  const s = (v: unknown) => (typeof v === "string" ? v : null);
  return rows.filter((r) => !Number(r.removed)).map((r) => ({ id: String(r.id), firstName: s(r.firstName), lastName: s(r.lastName), nickName: s(r.nickName), displayName: s(r.displayName) }));
}

/** Each written name matched to people in this church (confident only when exactly one person fits). */
export async function matchPeople(ctx: Ctx, b: Record<string, unknown>): Promise<{ matches: PersonMatch[] }> {
  if (!smartSwitch(ctx.churchId).on) fail("SMART_OFF", "fill from a photo is part of the Smart plan, which this church hasn't switched on");
  const names = (Array.isArray(b.names) ? b.names : []).slice(0, 60).map((n) => str(n).slice(0, 100));
  const people = await loadPeople(ctx, names);
  return { matches: names.map((n) => matchPerson(n, people)) };
}

/**
 * What this church chose the last time it paid this payee: from its own payments first, then from bank
 * lines it added to the books by hand (the bank page's "same as last time"). Never applied by itself.
 */
export async function lastTimeFor(ctx: Ctx, payee: string): Promise<{ payeeId: string | null; payeeName: string; times: number; accountId: string; fundId: string } | null> {
  const key = payeeKey(payee);
  if (!key) return null;
  const payees = await ctx.db.selectFrom("acctPayees").select(["id", "name"]).where("churchId", "=", ctx.churchId).execute();
  const p = payees.find((x) => payeeKey(x.name) === key);
  if (p) {
    const paid = await ctx.db.selectFrom("acctMoneyOut").select(["id", "paidOn"]).where("churchId", "=", ctx.churchId).where("payeeId", "=", p.id)
      .where("voidEntryId", "is", null).orderBy("paidOn", "desc").orderBy("createdAt", "desc").execute();
    if (paid.length) {
      const first = await ctx.db.selectFrom("acctMoneyOutLines").select(["accountId", "fundId"]).where("churchId", "=", ctx.churchId).where("moneyOutId", "=", paid[0].id)
        .orderBy("lineNo").executeTakeFirst();
      if (first) return { payeeId: p.id, payeeName: p.name, times: paid.length, accountId: first.accountId, fundId: first.fundId };
    }
  }
  const banks = await ctx.db.selectFrom("acctBankAccounts").select("id").where("churchId", "=", ctx.churchId).execute();
  for (const bank of banks) {
    const choice = (await pastChoices(ctx.db, { churchId: ctx.churchId, bankAccountId: bank.id })).get(`-${key}`);
    if (choice) return { payeeId: p?.id ?? null, payeeName: p?.name ?? payee, times: choice.times, accountId: choice.accountId, fundId: choice.fundId };
  }
  return null;
}

/** POST /smart/read-photo: read one photo of a count sheet, checks, deposit slip or bill. Writes nothing. */
export async function readPhoto(ctx: Ctx, b: Record<string, unknown>) {
  const reader = readerFor(ctx.churchId);
  const kind: PhotoKind = b.kind === "bill" ? "bill" : b.kind === "deposit" ? "deposit" : fail("BAD_INPUT", "say whether this is a deposit or a bill");
  const image = checkImage(b.image);
  const settings = await ctx.db.selectFrom("acctSettings").select("timeZone").where("churchId", "=", ctx.churchId).executeTakeFirst();
  if (!settings) fail("CHURCH_NOT_SET_UP", "accounting isn't switched on for this church yet");
  const today = churchToday(settings!.timeZone);
  let raw: unknown;
  try {
    raw = await reader.read({ kind, ...image, fileName: str(b.fileName).slice(0, 120), today });
  } catch (err) {
    // The provider's error says what went wrong with the call, never what was in the photo.
    const status = (err as { status?: number })?.status;
    console.error("[accounting] smart read-photo failed:", err instanceof Anthropic.APIError ? `${err.constructor.name} ${status ?? ""}` : String((err as Error)?.name ?? "error"));
    return fail("READER_DOWN", "we couldn't reach the reader just now. Nothing was filled in or saved. Try again in a minute");
  }
  const reading = parseReading(raw, image.height);
  if (!reading.readable) return { kind, ...reading };
  const funds = await ctx.db.selectFrom("acctFunds").select(["id", "name", "active"]).where("churchId", "=", ctx.churchId).execute();
  const lines = reading.lines.map((l) => ({ ...l, fundId: matchFund(l.fundText, funds) }));
  if (kind === "deposit") {
    const people = await loadPeople(ctx, lines.filter((l) => l.kind === "person").map((l) => l.from));
    return { kind, ...reading, lines: lines.map((l) => ({ ...l, person: l.kind === "person" ? matchPerson(l.from, people) : null })) };
  }
  return { kind, ...reading, lines, lastTime: reading.payee ? await lastTimeFor(ctx, reading.payee) : null };
}

// ---------- keeping the photo with the entry ----------

/** Where a kept photo lives: private storage (never public-read), one per deposit or payment. */
export interface PhotoStore {
  put(key: string, contentType: string, bytes: Buffer): Promise<void>;
  /** A short-lived link or a data URL, or null when there is no photo. */
  get(key: string): Promise<string | null>;
}

const privateStore: PhotoStore = {
  async put(key, contentType, bytes) {
    const { PersonFileStorage } = await import("../content/helpers/PersonFileStorage.js");
    await PersonFileStorage.store(key, contentType, bytes);
  },
  async get(key) {
    const { PersonFileStorage } = await import("../content/helpers/PersonFileStorage.js");
    const { EnvironmentBase } = await import("@churchapps/apihelper");
    if (EnvironmentBase.fileStore === "S3") {
      try { return await PersonFileStorage.s3DownloadUrl(key, key.split("/").pop() || "photo.jpg"); } catch { return null; }
    }
    const bytes = PersonFileStorage.readLocal(key);
    return bytes ? `data:image/jpeg;base64,${bytes.toString("base64")}` : null;
  }
};

let store: PhotoStore = privateStore;
export function setPhotoStoreForTests(s: PhotoStore | null) { store = s ?? privateStore; }

const SOURCES = { deposit: "acctDeposits", payment: "acctMoneyOut" } as const;
const photoKey = (churchId: string, source: keyof typeof SOURCES, id: string) => `${churchId}/accounting/photos/${source}/${id}.jpg`;

async function recordExists(ctx: Ctx, source: string, id: string): Promise<keyof typeof SOURCES> {
  if (source !== "deposit" && source !== "payment") fail("BAD_INPUT", "a photo is kept with a deposit or a payment");
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) fail("NOT_FOUND", "no such entry for this church");
  const s = source as keyof typeof SOURCES;
  const row = await ctx.db.selectFrom(SOURCES[s]).select("id").where("churchId", "=", ctx.churchId).where("id", "=", id).executeTakeFirst();
  if (!row) fail("NOT_FOUND", "no such entry for this church");
  return s;
}

/** POST /smart/photos: keep the photo with a deposit or payment the treasurer has just saved. */
export async function keepPhoto(ctx: Ctx, b: Record<string, unknown>) {
  if (!smartSwitch(ctx.churchId).on) fail("SMART_OFF", "fill from a photo is part of the Smart plan, which this church hasn't switched on");
  const source = await recordExists(ctx, str(b.source), str(b.id));
  const image = checkImage(b.image);
  if (image.mediaType !== "image/jpeg") fail("NOT_A_PHOTO", "the photo is kept as a JPG");
  await store.put(photoKey(ctx.churchId, source, str(b.id)), "image/jpeg", Buffer.from(image.data, "base64"));
  return { kept: true };
}

/** GET /smart/photos/:source/:id: the kept photo, for anyone who can see the books. Works with Smart switched off too. */
export async function photoOf(ctx: Ctx, source: string, id: string) {
  const s = await recordExists(ctx, source, id);
  const url = await store.get(photoKey(ctx.churchId, s, id));
  if (!url) fail("NOT_FOUND", "no photo was kept with this entry");
  return { url };
}
