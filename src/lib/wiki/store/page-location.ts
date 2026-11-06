/**
 * The client-safe home of the `.codewiki` name and of how a page's on-disk
 * location reads in the UI. Deliberately free of `node:*` imports so client components can
 * render a page's path through one interface instead of baking the `.codewiki`
 * directory name and `.mdx` extension into each surface. It is the client
 * door to {@link WIKI_DIR}; node-side modules take it from `layout.ts`, beside
 * the path builders, and both re-export the one declaration in the bins.
 */

import { WIKI_DIR } from "../../../../bin/wiki-dir.mjs";

// Declared beside the bins, which pair a source root with its in-repo wiki
// before any bundle loads (bin/wiki-target-rules.mjs).
export { WIKI_DIR };

/**
 * How a page's on-disk location reads in the UI: `.codewiki/<slug>.mdx`.
 * Centralizing this means the layout convention has one place to change, not one
 * per surface. A caller that knows the effective wiki dir (a project's ADR-0023
 * `outputPath` override) passes its label as `wikiBase`
 * (`effectiveWikiLabelBase`); one that omits it renders the in-repo default.
 */
export function pageFileLabel(slug: string, wikiBase = WIKI_DIR): string {
  return `${wikiBase}/${slug}.mdx`;
}
