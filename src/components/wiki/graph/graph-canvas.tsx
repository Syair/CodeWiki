"use client";

/**
 * The draw layer behind the renderer boundary (ADR-0017). The ONLY component
 * coupled to sigma — everything else (data, interaction state, controls) is
 * renderer-agnostic, so swapping renderers means rewriting just this file.
 *
 * Drives sigma + graphology directly rather than via @react-sigma/core: fewer
 * moving parts on React 19, and the boundary makes the choice invisible.
 */

import { useEffect, useRef } from "react";
import Graph from "graphology";
import Sigma from "sigma";
import forceAtlas2 from "graphology-layout-forceatlas2";
import { createNodeBorderProgram } from "@sigma/node-border";
import type { PageType } from "@/lib/wiki/schema";
import type { RefStatus } from "@/lib/drift";
import type { PageGraphData } from "@/lib/wiki/page-graph";
import {
  TYPE_COLOR,
  ORPHAN_RING,
  DRIFT_RING,
  RING_SIZE,
} from "./graph-theme";

const DIM_COLOR = "#cbd5e1"; // slate-300 — non-neighbors when something is focused

export type GraphCanvasProps = {
  data: PageGraphData;
  /** Currently focused node id (selection drives the peek card + centering). */
  selectedId: string | null;
  /** Page types currently shown; others are hidden. */
  visibleTypes: Set<PageType>;
  /** slug → drift state, present only when the drift overlay is on. */
  driftBySlug: Record<string, RefStatus> | null;
  /** Bumped to request re-centering the camera on `selectedId` (e.g. search). */
  centerSignal: number;
  onSelectNode: (id: string | null) => void;
  onOpenNode: (slug: string) => void;
};

export default function GraphCanvas({
  data,
  selectedId,
  visibleTypes,
  driftBySlug,
  centerSignal,
  onSelectNode,
  onOpenNode,
}: GraphCanvasProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const sigmaRef = useRef<Sigma | null>(null);
  const graphRef = useRef<Graph | null>(null);

  // Live mirrors of props/state the reducers read, so we never recreate sigma
  // just to restyle. Updated by the effects below, then `refresh()` repaints.
  const selectedRef = useRef<string | null>(selectedId);
  const hoveredRef = useRef<string | null>(null);
  const visibleRef = useRef<Set<PageType>>(visibleTypes);
  const driftRef = useRef<Record<string, RefStatus> | null>(driftBySlug);
  const slugByIdRef = useRef<Map<string, string>>(new Map());
  const onSelectRef = useRef(onSelectNode);
  const onOpenRef = useRef(onOpenNode);
  useEffect(() => {
    onSelectRef.current = onSelectNode;
    onOpenRef.current = onOpenNode;
  });

  // Build the graph + sigma instance once per dataset.
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const graph = new Graph();
    const slugById = new Map<string, string>();
    for (const n of data.nodes) {
      slugById.set(n.id, n.slug);
      graph.addNode(n.id, {
        label: n.title,
        slug: n.slug,
        pageType: n.type,
        isOrphan: n.isOrphan,
        color: TYPE_COLOR[n.type],
        size: 6,
        // Random seed positions; ForceAtlas2 needs non-coincident starts.
        x: Math.random(),
        y: Math.random(),
        ringColor: "#000000",
        ringSize: 0,
      });
    }
    for (const e of data.edges) {
      if (graph.hasNode(e.source) && graph.hasNode(e.target)) {
        graph.addEdge(e.source, e.target, { color: "#d8dee9", size: 1 });
      }
    }
    // Size nodes by inbound degree so hubs read as bigger.
    graph.forEachNode((node) => {
      const deg = graph.degree(node);
      graph.setNodeAttribute(node, "size", 5 + Math.min(deg, 12) * 1.2);
    });
    slugByIdRef.current = slugById;
    graphRef.current = graph;

    if (graph.order > 0) {
      const settings = forceAtlas2.inferSettings(graph);
      const iterations = Math.min(600, 120 + graph.order * 4);
      forceAtlas2.assign(graph, { iterations, settings });
    }

    const bordered = createNodeBorderProgram({
      borders: [
        {
          size: { attribute: "ringSize", defaultValue: 0, mode: "pixels" },
          color: { attribute: "ringColor", defaultValue: "#000000" },
        },
        { size: { fill: true }, color: { attribute: "color" } },
      ],
    });

    const sigma = new Sigma(graph, container, {
      allowInvalidContainer: true,
      defaultNodeType: "bordered",
      nodeProgramClasses: { bordered },
      labelDensity: 0.2,
      labelRenderedSizeThreshold: 7,
      labelFont: "var(--font-sans, system-ui), sans-serif",
      zIndex: true,
    });
    sigmaRef.current = sigma;

    sigma.setSetting("nodeReducer", (node, attrs) => {
      const res = { ...attrs } as typeof attrs & {
        ringColor: string;
        ringSize: number;
        hidden?: boolean;
        highlighted?: boolean;
        forceLabel?: boolean;
      };
      // Type filter
      if (!visibleRef.current.has(attrs.pageType as PageType)) {
        res.hidden = true;
        return res;
      }
      const active = hoveredRef.current ?? selectedRef.current;
      const g = graphRef.current;
      if (active && g) {
        if (node === active) {
          res.highlighted = true;
          res.forceLabel = true;
        } else if (g.areNeighbors(active, node)) {
          res.forceLabel = true;
        } else {
          res.color = DIM_COLOR;
          res.label = "";
        }
      }
      // Ring channel: drift overlay takes precedence; else orphan.
      let ring: string | null = null;
      const drift = driftRef.current;
      if (drift) {
        ring = DRIFT_RING[(drift[attrs.slug as string] ?? "unknown") as RefStatus];
      } else if (attrs.isOrphan) {
        ring = ORPHAN_RING;
      }
      res.ringColor = ring ?? "#000000";
      res.ringSize = ring ? RING_SIZE : 0;
      return res;
    });

    sigma.setSetting("edgeReducer", (edge, attrs) => {
      const res = { ...attrs } as typeof attrs & { hidden?: boolean };
      const g = graphRef.current;
      if (!g) return res;
      const [s, t] = g.extremities(edge);
      // Hide edges touching a type-filtered node.
      if (
        !visibleRef.current.has(g.getNodeAttribute(s, "pageType") as PageType) ||
        !visibleRef.current.has(g.getNodeAttribute(t, "pageType") as PageType)
      ) {
        res.hidden = true;
        return res;
      }
      const active = hoveredRef.current ?? selectedRef.current;
      if (active && s !== active && t !== active) res.hidden = true;
      return res;
    });

    sigma.on("clickNode", ({ node }) => onSelectRef.current(node));
    sigma.on("doubleClickNode", ({ node, event }) => {
      event.original.preventDefault();
      const slug = slugByIdRef.current.get(node);
      if (slug) onOpenRef.current(slug);
    });
    sigma.on("enterNode", ({ node }) => {
      hoveredRef.current = node;
      sigma.refresh({ skipIndexation: true });
    });
    sigma.on("leaveNode", () => {
      hoveredRef.current = null;
      sigma.refresh({ skipIndexation: true });
    });
    sigma.on("clickStage", () => onSelectRef.current(null));

    return () => {
      sigma.kill();
      sigmaRef.current = null;
      graphRef.current = null;
    };
  }, [data]);

  // Restyle (no rebuild) when selection / filters / drift change.
  useEffect(() => {
    selectedRef.current = selectedId;
    visibleRef.current = visibleTypes;
    driftRef.current = driftBySlug;
    sigmaRef.current?.refresh({ skipIndexation: true });
  }, [selectedId, visibleTypes, driftBySlug]);

  // Center the camera on the selected node when asked (search / "you are here").
  useEffect(() => {
    const sigma = sigmaRef.current;
    if (!sigma || !selectedId) return;
    try {
      const display = sigma.getNodeDisplayData(selectedId);
      if (display) {
        sigma.getCamera().animate(
          { x: display.x, y: display.y, ratio: 0.5 },
          { duration: 400 },
        );
      }
    } catch {
      // node not present — ignore
    }
  }, [centerSignal, selectedId]);

  return <div ref={containerRef} className="h-full w-full" />;
}
