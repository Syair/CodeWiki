/**
 * Visual vocabulary for the knowledge graph view (ADR-0017). Kept renderer-
 * agnostic and out of the canvas so the legend, filters, and sigma program all
 * read the same palette. Color is the **type** channel (ADR-0016 decision);
 * the node ring is the orphan / drift channel.
 */

import type { PageType } from "@/lib/wiki/schema";
import type { RefStatus } from "@/lib/drift";

/**
 * Node fill per page type. Chosen to stay legible on both the light and dark
 * reader backgrounds (WebGL fills can't pull from CSS theme tokens, so these
 * are explicit — see ADR-0017's accepted cost).
 */
export const TYPE_COLOR: Record<PageType, string> = {
  overview: "#10b981", // emerald
  flow: "#6366f1", // indigo — the priority page type
  module: "#f59e0b", // amber
  glossary: "#ec4899", // pink
};

export const TYPE_LABEL: Record<PageType, string> = {
  overview: "Overview",
  flow: "Flow",
  module: "Module",
  glossary: "Glossary",
};

/** Legend/filter order — Overview and Flow first, mirroring the sidebar. */
export const TYPE_ORDER: PageType[] = ["overview", "flow", "module", "glossary"];

/** Ring color for an orphan page (no inbound links, unreachable in-graph). */
export const ORPHAN_RING = "#f43f5e"; // rose

/**
 * Ring color per drift state for the drift overlay (COD-11). Fresh and unknown
 * draw no ring; only stale/broken warrant attention.
 */
export const DRIFT_RING: Record<RefStatus, string | null> = {
  fresh: null,
  unknown: null,
  stale: "#f59e0b", // amber
  broken: "#f43f5e", // rose
};

/** Ring thickness in pixels when a ring is shown. */
export const RING_SIZE = 3;
