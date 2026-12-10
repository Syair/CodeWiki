/**
 * First-level `/wiki/*` application routes that are not generated pages.
 * Generated storage slugs must never use one of these names because the
 * static route would shadow the page's legacy URL.
 */
export const STATIC_WIKI_ROUTE_SLUGS = [
  "ask",
  "consolidate",
  "coverage",
  "drift",
  "features",
  "models",
  "plan",
] as const;

/**
 * First-level `/wiki/*` words that are no route but a redirect `src/proxy.ts`
 * answers before any route, under either reader tree: a Page of one of these
 * slugs could never be opened at its URL, so none is given one. `workspace`
 * was the Workspace view until it moved to its own URL (COD-301).
 */
export const REDIRECTED_WIKI_ROUTE_SLUGS = ["workspace"] as const;

/**
 * Route words that became routes after a wiki could already hold a Page file
 * of that name. Such a Page is user-owned and stays readable and writable
 * under its storage slug, reached by its id permalink: only its legacy
 * `/wiki/<slug>` URL is lost to the route, and `listPageFiles` names the file
 * so the loss is reported. No new Page is given one of these slugs.
 */
export const GRANDFATHERED_ROUTE_SLUGS: readonly string[] = ["features"];

