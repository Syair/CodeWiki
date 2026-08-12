/**
 * The single home for the `.codewiki` name and for how a page's on-disk location
 * reads in the UI. Deliberately free of `node:*` imports so client components can
 * render a page's path through one interface instead of baking the `.codewiki`
 * directory name and `.mdx` extension into each surface (they used to appear as
 * literals in ~8 components). `layout.ts` re-exports {@link WIKI_DIR} from here
 * for the node-side path builders, so the string lives in exactly one place.
 */

/** Default wiki directory name, relative to the codebase being documented. */
export const WIKI_DIR = ".codewiki";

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
