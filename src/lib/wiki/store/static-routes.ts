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
  "graph",
  "models",
  "plan",
  "workspace",
] as const;

