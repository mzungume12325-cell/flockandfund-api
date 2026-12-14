// GENERATED from the accounting package (for-his-glory/accounting). Do not edit here:
// change it there, run its tests, then `node scripts/sync-to-api.mjs`.
import { randomInt } from "node:crypto";

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

/** An 11-character id like B1's, but from a secure random source (B1 uses Math.random). */
export function newId(): string {
  let id = "";
  for (let i = 0; i < 11; i++) id += ALPHABET[randomInt(ALPHABET.length)];
  return id;
}
