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

/** Authored cross-link edges (the always-on layer). */
export const LINK_EDGE_COLOR = "#d8dee9"; // slate-200

/**
 * Shared-citation overlap edges (COD-12) — a visibly distinct, cooler hue so
 * the "related but unlinked" layer reads apart from authored cross-links.
 */
export const OVERLAP_EDGE_COLOR = "#5eead4"; // teal-300

/**
 * Categorical palette for Louvain community hulls (COD-13), drawn as low-opacity
 * background regions *behind* the type-colored nodes (color stays the type
 * channel — ADR-0017 Q8). Communities beyond the palette wrap around; the fill
 * is faint enough that collisions read as "same cluster-ish", not a miscolor.
 */
export const COMMUNITY_COLORS = [
  "#6366f1", // indigo
  "#f59e0b", // amber
  "#10b981", // emerald
  "#ec4899", // pink
  "#0ea5e9", // sky
  "#a855f7", // purple
  "#ef4444", // red
  "#14b8a6", // teal
];

export function communityColor(community: number): string {
  return COMMUNITY_COLORS[community % COMMUNITY_COLORS.length];
}
