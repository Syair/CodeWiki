/**
 * Shared file access for drift capture and check: project-relative reads with
 * containment (a frontmatter path must never escape the target codebase) and
 * line-range slicing that matches how References cite lines (1-based,
 * inclusive).
 */

import { open, realpath } from "node:fs/promises";
import { resolve, sep } from "node:path";
import { normalizeRepositoryPath } from "@/lib/repository-path";

export type ProjectFile =
  | { kind: "ok"; text: string }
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
): Promise<ProjectFile> {
  const normalizedPath = normalizeRepositoryPath(relPath);
  if (!normalizedPath) {
    return { kind: "unsafe-path" };
  }
  // `cwd` may arrive un-normalized (e.g. CODEWIKI_TARGET set with forward
  // slashes on Windows), while `resolve()` always emits the OS-native
  // separator — comparing against the raw `cwd` would then never match.
  const root = resolve(cwd);
  const abs = resolve(root, normalizedPath);
  if (abs !== root && !abs.startsWith(root + sep)) {
    return { kind: "unsafe-path" };
  }
  try {
    // The lexical check above is only half of containment: `resolve()` does
    // not follow links, so a symlink (or Windows junction) inside the scanned
    // codebase would otherwise read its target outside the root. Realpath both
    // sides — a `cwd` that is itself reached through a link must still match —
    // and read the canonical path, leaving no link to race against.
    const [realRoot, real] = await Promise.all([realpath(root), realpath(abs)]);
    if (real !== realRoot && !real.startsWith(realRoot + sep)) {
      return { kind: "unsafe-path" };
    }
    // Read through the already-canonical path, but retain at most one byte
    // beyond the policy limit. That byte proves oversize without allocating or
    // decoding an arbitrarily large generated file.
    const handle = await open(real, "r");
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
      return { kind: "ok", text: bytes.subarray(0, total).toString("utf8") };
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

/** Read through a bounded, sweep-scoped Promise cache with LRU recency. */
export function readProjectFileCached(
  cwd: string,
  relPath: string,
  files: Map<string, Promise<ProjectFile>>,
  reader: typeof readProjectFile = readProjectFile,
): Promise<ProjectFile> {
  const hit = files.get(relPath);
  if (hit) {
    files.delete(relPath);
    files.set(relPath, hit);
    return hit;
  }
  const read = reader(cwd, relPath);
  files.set(relPath, read);
  while (files.size > MAX_FILE_CACHE_ENTRIES) {
    const oldest = files.keys().next().value;
    if (oldest === undefined) break;
    files.delete(oldest);
  }
  void read.catch(() => {
    if (files.get(relPath) === read) files.delete(relPath);
  });
  return read;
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
