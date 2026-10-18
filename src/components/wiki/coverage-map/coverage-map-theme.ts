/**
 * The Coverage Map's visual vocabulary: one entry per Coverage tier
 * (ADR-0030's Documented / Mapped / Unmapped), plus the small formatters its
 * labels share.
 *
 * Every colour here is a Tailwind class, not a hex string. The map is drawn in
 * SVG and DOM, so it *can* read the theme — unlike the knowledge graph, whose
 * WebGL fills are the reason `graph-theme.ts` freezes literal hexes
 * (ADR-0017's accepted cost). Frozen hexes here bought nothing and cost the
 * dark theme: a `#dcfce7` panel and a `fill-slate-900` label stayed light
 * whatever the reader had chosen.
 */

import type { CoverageMapNode, CoverageMapTier } from "@/lib/wiki/coverage/coverage-map";

export type TierStyle = {
  label: string;
  /** Solid tier colour as a background (legend dots, stat swatches). */
  dotBg: string;
  /** The same colour as an SVG fill / stroke. */
  fill: string;
  stroke: string;
  /** Faint tier wash behind an aggregate node, and the bar's empty track. */
  soft: string;
  /** Tier colour as text, for a percentage beside a count. */
  text: string;
  /** Tier as a pill. */
  chip: string;
};

export const TIER: Record<CoverageMapTier, TierStyle> = {
  documented: {
    label: "Documented",
    dotBg: "bg-emerald-500",
    fill: "fill-emerald-500",
    stroke: "stroke-emerald-500",
    soft: "fill-emerald-100 dark:fill-emerald-950",
    text: "text-emerald-700 dark:text-emerald-300",
    chip: "bg-emerald-100 text-emerald-900 dark:bg-emerald-950 dark:text-emerald-100",
  },
  mapped: {
    label: "Mapped",
    dotBg: "bg-amber-500",
    fill: "fill-amber-500",
    stroke: "stroke-amber-500",
    soft: "fill-amber-100 dark:fill-amber-950",
    text: "text-amber-700 dark:text-amber-300",
    chip: "bg-amber-100 text-amber-900 dark:bg-amber-950 dark:text-amber-100",
  },
  unmapped: {
    label: "Unmapped",
    dotBg: "bg-rose-500",
    fill: "fill-rose-500",
    stroke: "stroke-rose-500",
    soft: "fill-rose-100 dark:fill-rose-950",
    text: "text-rose-700 dark:text-rose-300",
    chip: "bg-rose-100 text-rose-900 dark:bg-rose-950 dark:text-rose-100",
  },
};

/** Legend, filter, and stat order — worst-covered last, as the totals read. */
export const TIER_ORDER: CoverageMapTier[] = ["documented", "mapped", "unmapped"];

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

export function pct(part: number, total: number): string {
  return total === 0 ? "0%" : `${Math.round((part / total) * 100)}%`;
}

export function shorten(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`;
}
