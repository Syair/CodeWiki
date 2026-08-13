/**
 * Shared file access for drift capture and check: project-relative reads with
 * containment (a frontmatter path must never escape the target codebase) and
 * line-range slicing that matches how References cite lines (1-based,
 * inclusive).
 */

import { readFile, realpath } from "node:fs/promises";
import { resolve, sep } from "node:path";
import { normalizeRepositoryPath } from "@/lib/repository-path";

export type ProjectFile =
  | { kind: "ok"; text: string }
  | { kind: "missing" }
  | { kind: "unsafe-path" };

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
    return { kind: "ok", text: await readFile(real, "utf8") };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return { kind: "missing" };
    }
    throw err;
  }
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
  if (start < 1 || end < start) return null;
  const lines = source.split("\n");
  if (end > lines.length) return null;
  return lines.slice(start - 1, end).join("\n");
}
