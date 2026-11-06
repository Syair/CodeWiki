/**
 * Fresh slug resolution for a new Page file. The writes themselves — the one
 * place a `<slug>.mdx` is created, replaced or removed — are private to
 * Publication's wiki transaction (`openWikiTransaction`, ADR-0047), so there
 * is no bypass to reach for.
 */

import { access } from "node:fs/promises";
import { constants } from "node:fs";
import { isValidSlug } from "./read";
import { slugify } from "./slug";
import { pagePath } from "./layout";

export { slugify } from "./slug";

async function exists(path: string): Promise<boolean> {
  try {
    await access(path, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Pick a slug that doesn't collide with an existing page — or with a reserved
 * route word. If the slugified candidate is free and valid, return it;
 * otherwise append `-2`, `-3`, … until it is. A title like "Graph" or "Drift"
 * slugifies onto a `/wiki/*` route (`RESERVED_SLUGS`), so it is *suffixed*
 * (`graph` → `graph-2`) exactly as `category-write.ts` mints Category slugs —
 * a Page may carry any title. Rejecting it here would throw away work already
 * done: the transaction resolves the slug after the agent has authored the
 * page. The claim that follows is atomic; this only proposes.
 */
export async function resolveSlug(
  candidate: string,
  wikiDir: string,
): Promise<string> {
  const base = slugify(candidate);
  // `slugify` falls back to "page", so the only invalid base is a reserved word
  // and the suffixed form always clears it. Kept as a guard, not a live path.
  if (!isValidSlug(base) && !isValidSlug(`${base}-2`)) {
    throw new Error(`Cannot derive a valid slug from "${candidate}"`);
  }
  let slug = base;
  let i = 2;
  while (!isValidSlug(slug) || (await exists(pagePath(wikiDir, slug)))) {
    slug = `${base}-${i++}`;
  }
  return slug;
}
