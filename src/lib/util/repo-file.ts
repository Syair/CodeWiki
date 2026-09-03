/**
 * The default "read a repository-relative file" seam Planning's fingerprinting
 * passes inject. Every caller had written the same closure inline, and each
 * one is a place a test substitutes its own reader — so the default belongs in
 * one place beside the type it satisfies.
 */

import { readFile } from "node:fs/promises";
import { join } from "node:path";

/** Read one repository-relative path as UTF-8 text. */
export type RepoFileReader = (path: string) => Promise<string>;

/** The filesystem-backed {@link RepoFileReader} rooted at `cwd`. */
export function repoFileReader(cwd: string): RepoFileReader {
  return (path) => readFile(join(cwd, path), "utf8");
}
