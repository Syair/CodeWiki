import {
  CLUSTERS_FILE,
  ROUTING_MAP_FILE,
  SURVEY_FILE,
  WIKI_GITATTRIBUTES_FILE,
  WIKI_GITIGNORE_FILE,
} from "@/lib/wiki/runtime/layout";
import { WIKI_POLICY_FILE } from "@/lib/wiki/runtime/policy";
import { isValidSlug } from "@/lib/wiki/page/read";

/**
 * The wiki-dir files `codewiki pr` stages (ADR-0059:102): the Pages, the
 * Routing map, `policy.json`, the hygiene files and the committed audit
 * trails. Everything else in the wiki dir (the ignored `.cache/` and
 * `.locks/`, a stray draft, a file another tool left) is left unstaged and
 * reported, so a review PR carries only what CodeWiki itself owns.
 */
const ALLOWLISTED_FILES: ReadonlySet<string> = new Set([
  ROUTING_MAP_FILE,
  WIKI_POLICY_FILE,
  WIKI_GITIGNORE_FILE,
  WIKI_GITATTRIBUTES_FILE,
  SURVEY_FILE,
  CLUSTERS_FILE,
]);

/** Is `rel`, a wiki-dir-relative posix path, one `codewiki pr` stages? */
export function isPrAllowlisted(rel: string): boolean {
  // Pages are flat (`<slug>.mdx` at the wiki dir's top), so anything nested
  // is some other tool's file.
  if (rel.includes("/")) return false;
  if (ALLOWLISTED_FILES.has(rel)) return true;
  return rel.endsWith(".mdx") && isValidSlug(rel.slice(0, -".mdx".length));
}

/** The Page slug an allowlisted path holds, or null for the other files. */
export function pageSlugOf(rel: string): string | null {
  return isPrAllowlisted(rel) && rel.endsWith(".mdx") ? rel.slice(0, -".mdx".length) : null;
}
