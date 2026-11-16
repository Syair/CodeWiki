import { PAGE_FILE_EXTENSION, wikiArtifactOf } from "./layout";
import { isValidSlug } from "./read";

/**
 * Is `rel`, a wiki-dir-relative posix path, one `codewiki pr` stages?
 * Exactly the committed artifacts of the wiki-dir manifest
 * (layout.ts): the Pages, the Routing map, `policy.json`, the Feature map, the
 * hygiene files and the committed audit trails. Everything else in the wiki dir (the
 * ignored `.cache/` and `.locks/`, a stray draft, a file another tool left) is
 * left unstaged and reported, so a review PR carries only what CodeWiki itself
 * owns.
 */
export function isPrAllowlisted(rel: string): boolean {
  // Pages are flat (`<slug>.mdx` at the wiki dir's top), so anything nested
  // is some other tool's file.
  if (rel.includes("/")) return false;
  const artifact = wikiArtifactOf(rel);
  if (!artifact?.committed) return false;
  return artifact.kind !== "suffix" || isValidSlug(rel.slice(0, -artifact.suffix.length));
}

/** The Page slug an allowlisted path holds, or null for the other files. */
export function pageSlugOf(rel: string): string | null {
  return isPrAllowlisted(rel) && rel.endsWith(PAGE_FILE_EXTENSION)
    ? rel.slice(0, -PAGE_FILE_EXTENSION.length)
    : null;
}
