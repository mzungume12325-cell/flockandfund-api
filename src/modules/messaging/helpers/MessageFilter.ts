// Flock & Fund: App Review guideline 1.2 asks for "a method for filtering objectionable material from being posted".
// No imports on purpose: MessageController loads it and its tests stub very little.
// A short starter list of words a church chat never needs. Matched as whole words, case-insensitive, with simple
// letter swaps (0→o, 1→i, 3→e, 4→a, 5→s, @→a, $→s) undone first. It stops the obvious; reports catch the rest.
const BLOCKED_WORDS = [
  "fuck",
  "fucking",
  "fucker",
  "motherfucker",
  "shit",
  "bullshit",
  "cunt",
  "bitch",
  "asshole",
  "dickhead",
  "bastard",
  "whore",
  "slut",
  "porn",
  "nigger",
  "nigga",
  "faggot",
  "fag",
  "retard",
  "kike",
  "spic",
  "chink",
  "tranny"
];
const BLOCKED_RE = new RegExp(`\\b(${BLOCKED_WORDS.join("|")})s?\\b`, "i");
const unswap = (text: string) => text.toLowerCase().replace(/0/g, "o").replace(/1/g, "i").replace(/3/g, "e").replace(/4|@/g, "a").replace(/5|\$/g, "s");

export class MessageFilter {
  // True when a new message should not be posted.
  static isObjectionable(text?: string | null): boolean {
    if (!text) return false;
    return BLOCKED_RE.test(text) || BLOCKED_RE.test(unswap(text));
  }
}
