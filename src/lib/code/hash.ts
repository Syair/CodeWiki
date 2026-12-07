/**
 * Content hashes for drift detection. The same normalization runs
 * at capture time (generation) and at check time (view) — a hash mismatch
 * must mean the code changed, never that line endings or trailing whitespace
 * differed between the two reads.
 */

import { createHash } from "node:crypto";

/** Normalize line endings and strip trailing whitespace per line. */
function normalizeForHash(text: string): string {
  return text
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => line.replace(/[ \t]+$/, ""))
    .join("\n")
    .trim();
}

/** Short content hash — 16 hex chars of sha256 over the normalized text. */
export function contentHash(text: string): string {
  return createHash("sha256")
    .update(normalizeForHash(text), "utf8")
    .digest("hex")
    .slice(0, 16);
}

/** Match the exact text when a consumer relies on positions from an earlier read. */
export function sourceFingerprint(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}
