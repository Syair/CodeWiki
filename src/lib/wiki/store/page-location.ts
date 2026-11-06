/**
 * The client-safe home of the `.codewiki` name and of how a page's on-disk
 * location reads in the UI. Deliberately free of `node:*` imports so client components can
 * render a page's path through one interface instead of baking the `.codewiki`
 * directory name and `.mdx` extension into each surface (they used to appear as
 * literals in ~8 components). `layout.ts` re-exports {@link WIKI_DIR} from here
 * for the node-side path builders, so the string lives in exactly one place.
 */

import { WIKI_DIR } from "../../../../bin/wiki-dir.mjs";

// Declared beside the bins, which pair a source root with its in-repo wiki
// before any bundle loads (bin/wiki-target-rules.mjs).
export { WIKI_DIR };

/**
 * How a page's on-disk location reads in the UI: `.codewiki/<slug>.mdx`.
 * Centralizing this means the layout convention has one place to change, not one
 * per surface. (A project's ADR-0023 `outputPath` override isn't reflected here
 * yet — every caller renders the in-repo default; wiring the effective wiki dir
 * through to these surfaces would be a separate change.)
 */
export function pageFileLabel(slug: string, wikiBase = WIKI_DIR): string {
  return `${wikiBase}/${slug}.mdx`;
}
