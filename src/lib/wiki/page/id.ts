/**
 * Immutable page identity.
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
import type { PageId } from "./id-format";

// Crockford base32 — excludes I, L, O, U to avoid transcription ambiguity.
const ENCODING = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const ENCODING_LEN = ENCODING.length;
const TIME_LEN = 10;
const RANDOM_LEN = 16;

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

/**
 * The encoder behind every id CodeWiki mints. Each kind of id wraps it in a
 * minting function of its own that brands the result, so call that one.
 */
export function newUlid(now: number = Date.now()): string {
  return encodeTime(now) + encodeRandom();
}

export function newPageId(now: number = Date.now()): PageId {
  return newUlid(now) as PageId;
}
