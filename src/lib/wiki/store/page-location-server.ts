import { isAbsolute, relative, sep } from "node:path";
import { toPosixPath } from "@/lib/util/path";
import { WIKI_DIR } from "./page-location";

/** Portable UI prefix for an effective wiki directory. */
export function effectiveWikiLabelBase(cwd: string, wikiDir: string): string {
  const inside = relative(cwd, wikiDir);
  if (inside === WIKI_DIR) return WIKI_DIR;
  if (inside && !inside.startsWith(`..${sep}`) && inside !== ".." && !isAbsolute(inside)) {
    return toPosixPath(inside);
  }
  // Absolute host paths expose usernames and are not portable across machines.
  return "[external wiki]";
}
