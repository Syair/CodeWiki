/**
 * Shared file access for drift capture and check: project-relative reads with
 * containment (a frontmatter path must never escape the target codebase) and
 * line-range slicing that matches how References cite lines (1-based,
 * inclusive).
 */

import { readFile } from "node:fs/promises";
import { isAbsolute, normalize, resolve, sep } from "node:path";

export type ProjectFile =
  | { kind: "ok"; text: string }
  | { kind: "missing" }
  | { kind: "unsafe-path" };

export async function readProjectFile(
  cwd: string,
  relPath: string,
): Promise<ProjectFile> {
  if (isAbsolute(relPath) || relPath.includes("\0")) {
    return { kind: "unsafe-path" };
  }
  const abs = resolve(cwd, normalize(relPath));
  if (abs !== cwd && !abs.startsWith(cwd + sep)) {
    return { kind: "unsafe-path" };
  }
  try {
    return { kind: "ok", text: await readFile(abs, "utf8") };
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
