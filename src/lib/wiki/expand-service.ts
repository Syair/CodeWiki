/**
 * Shared page-reference shaping (ADR-0020).
 *
 * `expandConcept` — the retrieve-or-generate orchestration this module used
 * to hold — was removed once the web reader's Selection→expand moved onto
 * `/api/generate/page` (provenance `selection`) and the MCP live endpoint's
 * write path became Direct authoring (`save-page.ts`); the route that called
 * it, `/api/expand`, is retired (ADR-0027 amendment, 2026-09-03). `pageRef`
 * survives: it's the shared {@link RoutingMapEntry} → API shape used by MCP
 * search results (`@/lib/wiki/operations.ts`).
 */

import { canonicalPageUrl } from "@/lib/wiki/page-url";
import type { RoutingMapEntry } from "@/lib/wiki/routing-map";

export type PageRef = { id: string; slug: string; title: string; url: string };

export function pageRef(entry: RoutingMapEntry): PageRef {
  return {
    id: entry.id,
    slug: entry.slug,
    title: entry.title,
    url: canonicalPageUrl(entry),
  };
}
