/**
 * The content-addressed identity digest used by Planning's machine-local
 * stores (Planning decisions, the Proposal queue's backlog, the Handoff
 * frontier, scout candidate ids).
 *
 * These digests are *persisted keys*: a decision recorded yesterday must still
 * match the same proposal today, and a backlog id must survive a restart. So
 * the algorithm, the encoding, and the truncation length are all part of the
 * data format — not an implementation detail a caller may vary. Every caller
 * hashes a `JSON.stringify`d payload it composes itself; only the digest step
 * is shared.
 *
 * Distinct from `drift/hash.ts`, which hashes *source* for drift evidence.
 */

import { createHash } from "node:crypto";

/** Full sha256 hex digest of a UTF-8 payload. */
export function sha256Hex(payload: string): string {
  return createHash("sha256").update(payload, "utf8").digest("hex");
}

/**
 * A truncated {@link sha256Hex} — long enough that collisions are not a
 * practical concern for one machine's planning state, short enough that the
 * ids stay readable in a log line or a cache filename.
 */
export function shortSha(payload: string, length = 20): string {
  return sha256Hex(payload).slice(0, length);
}
