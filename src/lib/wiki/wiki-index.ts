/**
 * Request-scoped materialization of the wiki index (COD-47, ADR-0013).
 *
 * The pages on disk are the source of truth; the routing map and the per-render
 * page read are caches. These `cache()`-wrapped variants make a single React
 * request (one server render) materialize each at most once and share it across
 * every component and reader in that render — the layout's sidebar, the page's
 * sidebar, the related-pages rail, and the graph all draw on one read.
 *
 * Scope is the request, deliberately (not a process-level cache): the map and
 * the page read also depend on page *bodies*, so a longer-lived cache would risk
 * the freshness contract ADR-0013/0019 warn about. `cache()` outside a render is
 * a safe no-op (it recomputes), so the plain cores — `loadWikiPages`
 * (`wiki-pages.ts`) and `loadOrBuildRoutingMap` (`routing-map.ts`) — are what
 * the MCP server, route handlers, and tests use; only RSC render paths import
 * these wrappers, keeping `react` out of the MCP bundle.
 */

import { cache } from "react";
import { loadWikiPages } from "@/lib/wiki/wiki-pages";
import { loadOrBuildRoutingMap } from "@/lib/wiki/routing-map";

export type { LoadedPage } from "@/lib/wiki/wiki-pages";

/** Request-scoped `loadWikiPages` — one disk read per render (app/RSC only). */
export const loadWikiPagesCached = cache(loadWikiPages);

/** Request-scoped `loadOrBuildRoutingMap` — one map materialization per render. */
export const ensureRoutingMap = cache(loadOrBuildRoutingMap);
