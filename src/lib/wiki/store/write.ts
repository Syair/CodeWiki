/**
 * Slug minting for a new Page file. The writes themselves — the one place a
 * `<slug>.mdx` is created, replaced or removed — are private to Publication's
 * wiki transaction (`openWikiTransaction`, ADR-0047), so there is no bypass
 * to reach for.
 */

import { pathExists } from "@/lib/fs/path-exists";
import { isValidSlug } from "./read";
import { slugify } from "@/lib/wiki/page/slug";
import { pagePath } from "./layout";

/**
 * The one slug rule for a new Page: its title slugified, suffixed `-2`, `-3`,
 * … past every slug `isTaken` claims and every reserved route word. A title
 * like "Graph" or "Drift" slugifies onto a `/wiki/*` route (`RESERVED_SLUGS`),
 * so it is *suffixed* (`graph` → `graph-2`) rather than rejected: a Page may
 * carry any title, and the minting happens after an Agent has authored it.
 * `slugify` falls back to "page", so the suffixed form always clears a
 * reserved word.
 */
export async function mintSlug(
  title: string,
  isTaken: (slug: string) => boolean | Promise<boolean>,
): Promise<string> {
  const base = slugify(title);
  let slug = base;
  let i = 2;
  while (!isValidSlug(slug) || (await isTaken(slug))) slug = `${base}-${i++}`;
  return slug;
}

/**
 * A slug free of every Page file in the wiki dir. The claim that follows is
 * atomic; this only proposes.
 */
export function resolveSlug(candidate: string, wikiDir: string): Promise<string> {
  return mintSlug(candidate, (slug) => pathExists(pagePath(wikiDir, slug)));
}
