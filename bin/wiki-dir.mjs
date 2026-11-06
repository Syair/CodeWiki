#!/usr/bin/env node
/**
 * The two wiki-dir names every reader of a wiki needs before anything else,
 * the bins included: the in-repo wiki dir and the Routing map inside it.
 * The full wiki-dir layout is declared in src/lib/wiki/store/layout.ts, which takes
 * these from here. No imports at all, so client components can read the name
 * too (src/lib/wiki/store/page-location.ts).
 */

/** Default wiki directory name, relative to the codebase being documented. */
export const WIKI_DIR = ".codewiki";

/** The committed Routing map (ADR-0013), the derived index of the whole wiki. */
export const ROUTING_MAP_FILE = "index.json";
