/**
 * The Coverage Map's reading of a node's tier, and the label shortener its
 * nodes share. The tier palette itself is `TIER_STYLE` in `vocab.ts`, shared
 * with the Coverage dashboard.
 */

import type { CoverageMapNode, CoverageMapTier } from "@/lib/wiki/coverage/coverage-map";

/**
 * The tier a node reads as: whichever tier holds the plurality of its files,
 * with Unmapped winning ties so a half-undocumented Area never looks settled.
 */
export function tierOf(node: CoverageMapNode): CoverageMapTier {
  if (
    node.counts.unmapped >= node.counts.documented &&
    node.counts.unmapped >= node.counts.mapped
  ) {
    return "unmapped";
  }
  return node.counts.documented >= node.counts.mapped ? "documented" : "mapped";
}

export function shorten(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`;
}
