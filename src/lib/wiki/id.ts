/**
 * Immutable page identity (ADR-0013).
 *
 * A page's `id` is assigned once at creation and never changes; cross-links
 * and reader routes resolve against it, so a page keeps its identity (and its
 * inbound links) when it is moved, re-parented, or its readable URL changes.
 *
 * Ids are ULID-style: a 48-bit millisecond timestamp followed by 80 bits of
 * randomness, Crockford-base32 encoded to 26 chars. This makes them opaque,
 * collision-resistant, and lexicographically sortable by creation time —
 * handy for stable ordering without a separate `created_at`.
 */

import { randomBytes } from "node:crypto";
import { isValidPageId } from "./id-format";

export { isValidPageId } from "./id-format";

// Crockford base32 — excludes I, L, O, U to avoid transcription ambiguity.
const ENCODING = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const ENCODING_LEN = ENCODING.length;
const TIME_LEN = 10;
const RANDOM_LEN = 16;

const DECODED = new Map([...ENCODING].map((char, index) => [char, index]));

function encodeTime(now: number): string {
  let n = now;
  let out = "";
  for (let i = 0; i < TIME_LEN; i++) {
    const mod = n % ENCODING_LEN;
    out = ENCODING[mod] + out;
    n = (n - mod) / ENCODING_LEN;
  }
  return out;
}

function encodeRandom(): string {
  const bytes = randomBytes(RANDOM_LEN);
  let out = "";
  for (let i = 0; i < RANDOM_LEN; i++) {
    out += ENCODING[bytes[i] % ENCODING_LEN];
  }
  return out;
}

/** Mint a fresh page id. `now` is injectable for deterministic tests. */
export function newPageId(now: number = Date.now()): string {
  return encodeTime(now) + encodeRandom();
}

/**
 * Read the immutable creation timestamp carried by a page id.
 *
 * Page ids are ULID-style, so an update keeps the original timestamp while a
 * newly-created page gets a fresh one.  Returning `null` for legacy UUIDs,
 * malformed values, and values outside the 48-bit timestamp range lets queue
 * callers choose a conservative migration fallback instead of guessing.
 */
export function pageIdCreatedAt(id: string): number | null {
  if (!isValidPageId(id)) return null;
  let value = 0;
  for (const char of id.slice(0, TIME_LEN)) {
    const digit = DECODED.get(char);
    if (digit === undefined) return null;
    value = value * ENCODING_LEN + digit;
  }
  // Ten base-32 digits carry 50 bits, while the format reserves the top two
  // bits so page timestamps stay within the documented 48-bit range.
  return value <= 0xffffffffffff ? value : null;
}
