/**
 * Shared file access for drift capture and check: project-relative reads with
 * containment (a frontmatter path must never escape the target codebase) and
 * line-range slicing that matches how References cite lines (1-based,
 * inclusive).
 */

import { open } from "node:fs/promises";
import { resolveContainedPath } from "@/lib/repository-path";
import { LruMap, memoAsync } from "@/lib/util/memo";
import { sourceFingerprint } from "./hash";

export type ProjectFile =
  | { kind: "ok"; text: string; fingerprint?: string }
  | { kind: "missing" }
  | { kind: "unsafe-path" }
  | { kind: "oversized"; bytes: number; limit: number };

/** Maximum UTF-8 bytes retained for one cited source file. */
export const MAX_CITED_FILE_BYTES = 1_048_576;
/** Maximum entries retained by a sweep-scoped cited-file Promise cache. */
export const MAX_FILE_CACHE_ENTRIES = 256;

export async function readProjectFile(
  cwd: string,
  relPath: string,
  { fingerprint = false, requireCanonicalPath = false } = {},
): Promise<ProjectFile> {
  // Frontmatter paths carry the strict authoring-boundary rule: no absolute
  // path, no `..` segment at all. Containment is then the shared gate — the
  // realpath half matters because `resolve()` does not follow links, so a
  // symlink (or Windows junction) inside the scanned codebase would otherwise
  // read its target outside the root.
  const contained = await resolveContainedPath(cwd, relPath, { lexical: "repository" });
  if (!contained.ok) {
    if (contained.reason !== "io-error") return { kind: "unsafe-path" };
    if (contained.error.code === "ENOENT") return { kind: "missing" };
    throw contained.error;
  }
  if (requireCanonicalPath && contained.canonicalPath !== contained.path) return { kind: "unsafe-path" };
  try {
    // Read through the already-canonical path, but retain at most one byte
    // beyond the policy limit. That byte proves oversize without allocating or
    // decoding an arbitrarily large generated file.
    const handle = await open(contained.real, "r");
    try {
      const bytes = Buffer.allocUnsafe(MAX_CITED_FILE_BYTES + 1);
      let total = 0;
      while (total < bytes.byteLength) {
        const { bytesRead } = await handle.read(
          bytes,
          total,
          bytes.byteLength - total,
          total,
        );
        total += bytesRead;
        if (bytesRead === 0) break;
      }
      if (total > MAX_CITED_FILE_BYTES) {
        return {
          kind: "oversized",
          // For a large file this is the observed lower bound, not a claimed
          // full size; callers phrase it as "at least" in the reason.
          bytes: total,
          limit: MAX_CITED_FILE_BYTES,
        };
      }
      const source = bytes.subarray(0, total);
      return {
        kind: "ok",
        text: source.toString("utf8"),
        // Decoding malformed UTF-8 can collapse distinct byte sequences into the same text.
        ...(fingerprint && { fingerprint: sourceFingerprint(source) }),
      };
    } finally {
      await handle.close();
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return { kind: "missing" };
    }
    throw err;
  }
}

/** A sweep-scoped cited-file cache, bounded with LRU recency. */
export function createFileCache(): LruMap<string, Promise<ProjectFile>> {
  return new LruMap(MAX_FILE_CACHE_ENTRIES);
}

/** Read through a sweep-scoped Promise cache from {@link createFileCache}. */
export function readProjectFileCached(
  cwd: string,
  relPath: string,
  files: Map<string, Promise<ProjectFile>>,
  reader: typeof readProjectFile = readProjectFile,
): Promise<ProjectFile> {
  return memoAsync(files, relPath, () => reader(cwd, relPath));
}

/**
 * Slice a 1-based inclusive line range out of a source string. Returns null
 * when the range falls outside the file — the Broken condition for a
 * lines-kind Reference.
 */
export function sliceLines(
  source: string,
  range: [number, number],
): string | null {
  const [start, end] = range;
  if (
    !Number.isInteger(start) ||
    !Number.isInteger(end) ||
    start < 1 ||
    end < start
  ) {
    return null;
  }
  // A terminal newline terminates the final logical line; it does not create
  // another addressable empty line. An actually empty file has zero lines.
  const lines = source === "" ? [] : source.split("\n");
  if (source.endsWith("\n")) lines.pop();
  if (end > lines.length) return null;
  return lines.slice(start - 1, end).join("\n");
}
