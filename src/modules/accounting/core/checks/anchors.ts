// GENERATED from the accounting package (for-his-glory/accounting). Do not edit here:
// change it there, run its tests, then `node scripts/sync-to-api.mjs`.
import type { Kysely } from "kysely";
import type { AccountingDatabase } from "../db/types.js";
import { newId } from "../ids.js";
import { nowUtc } from "../dates.js";
import { headAnchor, type ChainAnchor } from "./verifyLedger.js";

// Ledger fingerprints kept outside the database (decided 2026-12-13: a monthly email to the
// treasurer). The hash chain catches changes to old entries, but someone who can write the
// database could cut entries off the end, or rewrite the chain from some point and rehash it.
// A fingerprint emailed out can't be reached from the database, so comparing against it
// (verifyLedger's `anchors`) catches that for everything up to the newest fingerprint.
//
// Each email carries one machine-readable fingerprint, so the treasurer (or we) can paste any
// number of old emails into the check:
//   FHG-LEDGER-ANCHOR v1 <churchId> <entryNumber>
//   <hash, as four groups of 16>
// Reading it back ignores line breaks, extra spaces and "> " quote marks, because mail clients
// wrap and quote long lines when a message is forwarded or replied to.

const LINE = /FHG-LEDGER-ANCHOR v1 ([A-Za-z0-9_-]{11}) (\d+) ((?:[0-9a-f] ?){64})(?![0-9a-f])/g;
export const ANCHOR_INTERVAL_DAYS = 28;

export function anchorLine(churchId: string, a: ChainAnchor): string {
  return `FHG-LEDGER-ANCHOR v1 ${churchId} ${a.entryNumber}\n${a.hash.match(/.{16}/g)!.join(" ")}`;
}

export interface ParsedAnchors {
  anchors: ChainAnchor[];
  /** Two fingerprints for the same entry that disagree: one of the emails, or the ledger, was tampered with. */
  conflicts: string[];
}

/**
 * Pull this church's fingerprints out of pasted email text (other churches' are ignored).
 * Always show the person how many were found: zero means the paste didn't contain any, not
 * that the books are fine.
 */
export function parseAnchors(text: string, churchId: string): ParsedAnchors {
  const flat = text.split(/\r?\n/).map((l) => l.replace(/^[\s>]+/, "")).join(" ").replace(/\s+/g, " ");
  const out = new Map<number, string>();
  const conflicts: string[] = [];
  for (const m of flat.matchAll(LINE)) {
    if (m[1] !== churchId) continue;
    const n = Number(m[2]);
    const hash = m[3].replace(/ /g, "");
    const seen = out.get(n);
    if (seen === undefined) out.set(n, hash);
    else if (seen !== hash) conflicts.push(`two fingerprints for entry #${n} disagree (${seen.slice(0, 12)}... and ${hash.slice(0, 12)}...)`);
  }
  return { anchors: [...out].map(([entryNumber, hash]) => ({ entryNumber, hash })), conflicts };
}

export interface AnchorEmail {
  to: string;
  subject: string;
  text: string;
}

export function anchorEmail(churchId: string, churchName: string, to: string, a: ChainAnchor, asOf: string): AnchorEmail {
  return {
    to,
    subject: `${churchName}: monthly ledger fingerprint`,
    text: [
      `This is ${churchName}'s monthly ledger fingerprint, as of ${asOf}.`,
      ``,
      `Please keep this email (a folder or label is fine). It lets us prove the church's books`,
      `haven't been changed behind your back: if anyone ever altered or removed an entry, the`,
      `fingerprint below would stop matching. There's nothing you need to do.`,
      ``,
      `Entries so far: ${a.entryNumber}`,
      ``,
      anchorLine(churchId, a),
    ].join("\n"),
  };
}

/**
 * Send the fingerprint if none went out in the last ANCHOR_INTERVAL_DAYS. Run it daily; the
 * caller supplies `send` (B1's email helper in the fork). Logs only after the send succeeds.
 */
export async function sendAnchorIfDue(
  db: Kysely<AccountingDatabase>,
  input: { churchId: string; churchName: string; to: string; send: (email: AnchorEmail) => Promise<void>; now?: Date },
): Promise<"sent" | "not_due" | "empty"> {
  const now = input.now ?? new Date();
  const since = new Date(now.getTime() - ANCHOR_INTERVAL_DAYS * 86_400_000).toISOString().replace("T", " ").slice(0, 23);
  const recent = await db.selectFrom("acctAnchorSends").select("id")
    .where("churchId", "=", input.churchId).where("sentAt", ">", since).executeTakeFirst();
  if (recent) return "not_due";
  const head = await headAnchor(db, input.churchId);
  if (!head) return "empty";
  await input.send(anchorEmail(input.churchId, input.churchName, input.to, head, now.toISOString().slice(0, 10)));
  await db.insertInto("acctAnchorSends").values({
    id: newId(), churchId: input.churchId, entryNumber: head.entryNumber, hash: head.hash,
    sentAt: input.now ? now.toISOString().replace("T", " ").slice(0, 23) : nowUtc(), sentTo: input.to.slice(0, 255),
  }).execute();
  return "sent";
}
