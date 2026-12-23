"use client";

/**
 * The Coverage Map's drawing surface: one level of the map as an SVG of
 * aggregate cards and file dots, with the import edges between them.
 *
 * Layout is deterministic, not force-directed — a level is a bounded set the
 * server already chose, so a stable grid keeps a node in the same place across
 * a filter change and makes the drill-down animation read as a zoom rather
 * than a reshuffle.
 */

import { useMemo, useState } from "react";
import type { CoverageMapEdge, CoverageMapNode } from "@/lib/wiki/coverage/coverage-map";
import { shorten, tierOf } from "./coverage-map-theme";
import { TIER_STYLE as TIER } from "../vocab";

type PositionedNode = CoverageMapNode & { x: number; y: number };

function positionNodes(
  nodes: readonly CoverageMapNode[],
): PositionedNode[] {
  if (nodes.length === 0) return [];
  if (nodes.length === 1) return [{ ...nodes[0], x: 500, y: 285 }];
  const columns = Math.min(6, Math.max(2, Math.ceil(Math.sqrt(nodes.length * 1.45))));
  const rows = Math.ceil(nodes.length / columns);
  const width = 820;
  const height = 440;
  const xStep = columns === 1 ? 0 : width / (columns - 1);
  const yStep = rows === 1 ? 0 : height / (rows - 1);
  return nodes.map((node, index) => {
    const row = Math.floor(index / columns);
    const column = index % columns;
    const rowCount = Math.min(columns, nodes.length - row * columns);
    const rowOffset = ((columns - rowCount) * xStep) / 2;
    return {
      ...node,
      x: 90 + rowOffset + column * xStep,
      y: rows === 1 ? 285 : 70 + row * yStep + (column % 2 === 0 ? 0 : 14),
    };
  });
}

export function MapCanvas({
  nodes,
  edges,
  selectedId,
  onOpen,
}: {
  nodes: CoverageMapNode[];
  edges: CoverageMapEdge[];
  selectedId: string | null;
  onOpen: (node: CoverageMapNode) => void;
}) {
  const positioned = useMemo(() => positionNodes(nodes), [nodes]);
  const byId = useMemo(
    () => new Map(positioned.map((node) => [node.id, node])),
    [positioned],
  );
  // Each node is a focusable `<g>` that turns the browser's own focus ring off.
  // Tracking focus lets us draw a replacement *inside* the SVG: CSS `outline`
  // support on SVG containers varies by engine, and a keyboard user tabbing
  // through a 40-node map with no visible position has no way to use it at all.
  const [focusedId, setFocusedId] = useState<string | null>(null);

  if (nodes.length === 0) {
    return (
      <div className="flex h-full items-center justify-center text-sm text-muted-foreground">
        No nodes match these filters.
      </div>
    );
  }

  return (
    <svg
      viewBox="0 0 1000 570"
      className="h-full min-h-[28rem] w-full"
      role="group"
      aria-label="Interactive Coverage Map"
    >
      <g aria-hidden="true">
        {edges.map((edge, index) => {
          const source = byId.get(edge.source);
          const target = byId.get(edge.target);
          if (!source || !target) return null;
          const bend = (index % 2 === 0 ? 1 : -1) * Math.min(38, Math.abs(target.x - source.x) / 8);
          const midX = (source.x + target.x) / 2;
          const midY = (source.y + target.y) / 2 + bend;
          return (
            <path
              key={`${edge.source}:${edge.target}`}
              d={`M ${source.x} ${source.y} Q ${midX} ${midY} ${target.x} ${target.y}`}
              fill="none"
              className="stroke-flow-line"
              strokeOpacity={0.35}
              strokeWidth={Math.min(4, 0.8 + Math.log2(edge.weight + 1) * 0.7)}
              strokeLinecap="round"
            />
          );
        })}
      </g>

      {positioned.map((node) => (
        <MapNode
          key={node.id}
          node={node}
          selected={selectedId === node.id}
          focused={focusedId === node.id}
          onOpen={() => onOpen(node)}
          onFocus={() => setFocusedId(node.id)}
          onBlur={() => setFocusedId(null)}
        />
      ))}
    </svg>
  );
}

function MapNode({
  node,
  selected,
  focused,
  onOpen,
  onFocus,
  onBlur,
}: {
  node: PositionedNode;
  selected: boolean;
  focused: boolean;
  onOpen: () => void;
  onFocus: () => void;
  onBlur: () => void;
}) {
  return (
    <g
      transform={`translate(${node.x} ${node.y})`}
      role="button"
      tabIndex={0}
      aria-label={`${node.title}. ${node.subtitle}. ${node.navigable ? "Open next level" : "Show file details"}`}
      className="cursor-pointer outline-none"
      onClick={onOpen}
      onFocus={onFocus}
      onBlur={onBlur}
      onKeyDown={(event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          onOpen();
        }
      }}
    >
      <title>{`${node.title} — ${node.subtitle}`}</title>
      {node.kind === "file" ? (
        <FileNode node={node} selected={selected} focused={focused} />
      ) : (
        <AggregateNode node={node} selected={selected} focused={focused} />
      )}
    </g>
  );
}

/** A single source file: radius carries import degree, fill carries its tier. */
function FileNode({
  node,
  selected,
  focused,
}: {
  node: PositionedNode;
  selected: boolean;
  focused: boolean;
}) {
  const colors = TIER[tierOf(node)];
  const radius = 10 + Math.min(11, Math.sqrt(node.degree) * 1.6);
  return (
    <>
      {focused ? (
        <circle
          r={radius + 11}
          fill="none"
          stroke="currentColor"
          className="text-ring"
          strokeWidth="2.5"
          strokeDasharray="4 3"
        />
      ) : null}
      {selected ? (
        <circle
          r={radius + 7}
          fill="none"
          strokeWidth="3"
          opacity="0.45"
          className={colors.stroke}
        />
      ) : null}
      <circle
        r={radius}
        strokeWidth="3"
        className={`${colors.fill} stroke-background transition-[r,opacity] duration-200 hover:opacity-80`}
      />
      <text
        y={radius + 18}
        textAnchor="middle"
        className="fill-foreground text-[11px] font-medium"
      >
        {shorten(node.title, 18)}
      </text>
      <text
        y={radius + 33}
        textAnchor="middle"
        className="fill-muted-foreground text-[9px]"
      >
        degree {node.degree}
      </text>
    </>
  );
}

/**
 * An Area or directory: a card whose bar is the tier mix of its files and
 * whose dot is the tier that holds most of them. The card itself is neutral:
 * filled with its tier, a level that is mostly documented was a wall of green
 * and the one Area that needs work did not stand out from it.
 */
function AggregateNode({
  node,
  selected,
  focused,
}: {
  node: PositionedNode;
  selected: boolean;
  focused: boolean;
}) {
  const tier = tierOf(node);
  const colors = TIER[tier];
  const barWidth = 124;
  const documentedWidth = (node.counts.documented / node.fileCount) * barWidth;
  const mappedWidth = (node.counts.mapped / node.fileCount) * barWidth;
  return (
    <>
      {focused ? (
        <rect
          x="-84"
          y="-45"
          width="168"
          height="90"
          rx="16"
          fill="none"
          stroke="currentColor"
          className="text-ring"
          strokeWidth="2.5"
          strokeDasharray="4 3"
        />
      ) : null}
      <rect
        x="-78"
        y="-39"
        width="156"
        height="78"
        rx="12"
        strokeWidth={selected ? 3 : 1.25}
        className={`${tier === "unmapped" ? colors.soft : "fill-card"} ${selected || tier === "unmapped" ? colors.stroke : "stroke-border"} drop-shadow-xs transition-[stroke] duration-200 hover:stroke-primary`}
      />
      <circle cx="-58" cy="-18" r="4" className={colors.fill} />
      <text x="-48" y="-14" className="fill-foreground text-[12px] font-semibold">
        {shorten(node.title, 18)}
      </text>
      <text x="-62" y="4" className="fill-muted-foreground text-[9px]">
        {shorten(node.subtitle, 29)}
      </text>
      <rect
        x="-62"
        y="17"
        width={barWidth}
        height="6"
        rx="3"
        className="fill-muted"
      />
      <rect
        x="-62"
        y="17"
        width={documentedWidth}
        height="6"
        rx="3"
        className={TIER.documented.fill}
      />
      <rect
        x={-62 + documentedWidth}
        y="17"
        width={mappedWidth}
        height="6"
        className={TIER.mapped.fill}
      />
    </>
  );
}
