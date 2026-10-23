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
import FA2Layout from "graphology-layout-forceatlas2/worker";
import louvain from "graphology-communities-louvain";
import { createNodeBorderProgram } from "@sigma/node-border";
import type { PageType } from "@/lib/wiki/page/schema";
import type { RefStatus } from "@/lib/drift/check";
import type { GraphRenderData } from "@/lib/wiki/links/graph-payload";
import {
  TYPE_COLOR,
  ORPHAN_RING,
  DRIFT_RING,
  RING_SIZE,
  LINK_EDGE_COLOR,
  OVERLAP_EDGE_COLOR,
  communityColor,
} from "./graph-theme";
import { convexHull, padHull, centroid, type Point } from "./hull";

const DIM_COLOR = "#cbd5e1"; // slate-300 — non-neighbors when something is focused

// The on-demand code neighborhood (COD-14) injects a single transient node for
// the focused file. Its id is a sentinel that can't collide with a page id, and
// its edges to citing pages share a key prefix so they're easy to drop.
const CODE_NODE_ID = " codefile";
const CODE_EDGE_PREFIX = " codeedge:";
const CODE_COLOR = "#475569"; // slate-600 — visibly not a page type color

function basename(path: string): string {
  const parts = path.split("/");
  return parts[parts.length - 1] || path;
}

/** `#rrggbb` + alpha → `rgba(...)` for the translucent hull fills/strokes. */
function rgba(hex: string, alpha: number): string {
  const n = parseInt(hex.slice(1), 16);
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${alpha})`;
}

/** Pixels a community hull is padded out past its nodes. */
const HULL_PAD = 26;

/**
 * ForceAtlas2 passes to run before the layout is considered settled. The number
 * needed grows sub-linearly with order — a big graph finds its shape in fewer
 * passes than a small one needs to spread out — so the budget is divided by
 * `sqrt(order)` rather than multiplied by order. A wiki this repo's size still
 * gets the full 600; a thousand-page one no longer asks for the same 600 passes
 * over sixty times the work.
 */
const LAYOUT_ITERATION_BUDGET = 9_000;
const LAYOUT_MIN_ITERATIONS = 200;
const LAYOUT_MAX_ITERATIONS = 600;

function layoutIterations(order: number): number {
  return Math.max(
    LAYOUT_MIN_ITERATIONS,
    Math.min(
      LAYOUT_MAX_ITERATIONS,
      Math.round(LAYOUT_ITERATION_BUDGET / Math.sqrt(order)),
    ),
  );
}

/**
 * Lay the graph out with ForceAtlas2 **off the main thread**, and return the
 * teardown that stops it. Two things were wrong with running `assign` inline:
 * the tab froze for the whole run (no paint, no input), and
 * `forceAtlas2.inferSettings` only turns Barnes-Hut on above 2000 nodes — so
 * every graph the app actually draws paid O(N^2) repulsion per pass, worst
 * exactly at the threshold. The worker fixes the freeze; forcing
 * `barnesHutOptimize` fixes the cliff (the approximation is invisible here).
 *
 * The supervisor posts one pass's positions per message, so counting the
 * graph's bulk attribute updates counts passes: at the target we kill the
 * worker, which also unbinds the supervisor's own graph listeners so the
 * code-neighborhood effect's node churn can't respawn it. The returned teardown
 * is idempotent — unmount calls it whether or not the layout already settled.
 */
function startLayout(graph: Graph): () => void {
  const settings = { ...forceAtlas2.inferSettings(graph), barnesHutOptimize: true };
  const iterations = layoutIterations(graph.order);

  let layout: FA2Layout;
  try {
    layout = new FA2Layout(graph, { settings });
  } catch {
    // No worker in this host: better a blocking pass than a graph left in its
    // random seed positions.
    forceAtlas2.assign(graph, { iterations, settings });
    return () => {};
  }

  let passes = 0;
  let stopped = false;
  let killed = false;
  let killTimer: ReturnType<typeof setTimeout> | null = null;
  const kill = (): void => {
    if (killed) return;
    killed = true;
    if (killTimer !== null) clearTimeout(killTimer);
    killTimer = null;
    layout.kill();
  };
  const settle = (): void => {
    if (stopped) return;
    stopped = true;
    graph.removeListener("eachNodeAttributesUpdated", tick);
    // `tick` runs synchronously inside FA2's message handler. Killing there
    // clears `layout.matrices` before that handler finishes writing to it. Stop
    // message processing now, then release worker memory on the next task.
    layout.stop();
    killTimer = setTimeout(kill, 0);
  };
  const tick = (): void => {
    if (++passes >= iterations) settle();
  };
  graph.on("eachNodeAttributesUpdated", tick);
  layout.start();
  return () => {
    if (!stopped) {
      stopped = true;
      graph.removeListener("eachNodeAttributesUpdated", tick);
      layout.stop();
    }
    kill();
  };
}

export type GraphCanvasProps = {
  data: GraphRenderData;
  /** Currently focused node id (selection drives the peek card + centering). */
  selectedId: string | null;
  /** Page types currently shown; others are hidden. */
  visibleTypes: Set<PageType>;
  /** slug → drift state, present only when the drift overlay is on. */
  driftBySlug: Record<string, RefStatus> | null;
  /** Draw the shared-citation overlap edges layer (COD-12). */
  showOverlap: boolean;
  /** Draw Louvain community hulls behind the nodes (COD-13). */
  showHulls: boolean;
  /**
   * Focused code file (COD-14): when set, the canvas reveals a transient code
   * node linked to the pages that cite it and isolates that neighborhood.
   */
  focusedFile: { path: string; pageIds: string[] } | null;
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
  showOverlap,
  showHulls,
  focusedFile,
  centerSignal,
  onSelectNode,
  onOpenNode,
}: GraphCanvasProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const hullCanvasRef = useRef<HTMLCanvasElement>(null);
  const sigmaRef = useRef<Sigma | null>(null);
  const graphRef = useRef<Graph | null>(null);

  // Live mirrors of props/state the reducers read, so we never recreate sigma
  // just to restyle. Updated by the effects below, then `refresh()` repaints.
  const selectedRef = useRef<string | null>(selectedId);
  const hoveredRef = useRef<string | null>(null);
  const visibleRef = useRef<Set<PageType>>(visibleTypes);
  const driftRef = useRef<Record<string, RefStatus> | null>(driftBySlug);
  const showOverlapRef = useRef<boolean>(showOverlap);
  const showHullsRef = useRef<boolean>(showHulls);
  // When focused on a file, the set of node ids to keep visible (code node +
  // citing pages); null when not in code-neighborhood mode.
  const fileFocusRef = useRef<Set<string> | null>(null);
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
        graph.addEdge(e.source, e.target, {
          kind: "link",
          color: LINK_EDGE_COLOR,
          size: 1,
        });
      }
    }
    // Size nodes by authored-link degree so hubs read as bigger — computed
    // before overlap edges are added so the shared-citation layer doesn't
    // inflate node sizes.
    graph.forEachNode((node) => {
      const deg = graph.degree(node);
      graph.setNodeAttribute(node, "size", 5 + Math.min(deg, 12) * 1.2);
    });

    // Shared-citation overlap edges (COD-12): a distinct, toggleable layer.
    // Keyed so they never collide with cross-links (already-linked pairs were
    // excluded upstream) and are easy to tell apart in the reducers.
    for (const e of data.overlapEdges) {
      if (graph.hasNode(e.source) && graph.hasNode(e.target)) {
        graph.addEdgeWithKey(`ov:${e.source}:${e.target}`, e.source, e.target, {
          kind: "overlap",
          color: OVERLAP_EDGE_COLOR,
          size: 1,
        });
      }
    }

    slugByIdRef.current = slugById;
    graphRef.current = graph;
    fileFocusRef.current = null; // a fresh dataset clears any code-neighborhood

    const stopLayout = graph.order > 0 ? startLayout(graph) : () => {};

    // Louvain communities (COD-13) over the *denser* graph (cross-links +
    // overlap) — overlap edges are what make the clustering meaningful, even
    // when their layer is visually off. Stamped as a node attribute the hull
    // overlay reads. Guarded: louvain throws on an edgeless graph.
    if (graph.size > 0) {
      try {
        louvain.assign(graph, { nodeCommunityAttribute: "community" });
      } catch {
        // leave communities unset — hulls simply won't draw
      }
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
      // Code-neighborhood mode (COD-14) takes precedence: show only the code
      // node and its citing pages, full strength, no type filter or dimming.
      const focus = fileFocusRef.current;
      if (focus) {
        if (!focus.has(node)) {
          res.hidden = true;
          return res;
        }
        res.ringColor = "#000000";
        res.ringSize = 0;
        res.forceLabel = true;
        return res;
      }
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
      // Code-neighborhood mode: show only edges incident to the code node.
      const focus = fileFocusRef.current;
      if (focus) {
        if (s !== CODE_NODE_ID && t !== CODE_NODE_ID) res.hidden = true;
        return res;
      }
      // Shared-citation overlap layer (COD-12): off unless toggled on.
      if (attrs.kind === "overlap" && !showOverlapRef.current) {
        res.hidden = true;
        return res;
      }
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

    // Louvain community hulls (COD-13): drawn on a canvas *behind* sigma, synced
    // to the camera via `afterRender`. Color stays the type channel on the nodes
    // (ADR-0017 Q8); the hull is a faint background region per community.
    const drawHulls = () => {
      const canvas = hullCanvasRef.current;
      const g = graphRef.current;
      if (!canvas || !g) return;
      const ctx = canvas.getContext("2d");
      if (!ctx) return;

      const dpr = window.devicePixelRatio || 1;
      const w = container.clientWidth;
      const h = container.clientHeight;
      if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
        canvas.width = Math.round(w * dpr);
        canvas.height = Math.round(h * dpr);
        canvas.style.width = `${w}px`;
        canvas.style.height = `${h}px`;
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, w, h);

      // Hulls are off in the toggle and suppressed in code-neighborhood mode.
      if (!showHullsRef.current || fileFocusRef.current) return;

      const groups = new Map<number, Point[]>();
      g.forEachNode((node, attrs) => {
        if (node === CODE_NODE_ID) return;
        const community = attrs.community as number | undefined;
        if (community === undefined) return;
        if (!visibleRef.current.has(attrs.pageType as PageType)) return; // respect filter
        const vp = sigma.graphToViewport({ x: attrs.x as number, y: attrs.y as number });
        const arr = groups.get(community) ?? [];
        arr.push({ x: vp.x, y: vp.y });
        groups.set(community, arr);
      });

      // Larger communities first so a small cluster nested inside stays visible.
      for (const [community, pts] of [...groups].sort((a, b) => b[1].length - a[1].length)) {
        const color = communityColor(community);
        ctx.fillStyle = rgba(color, 0.1);
        ctx.strokeStyle = rgba(color, 0.35);
        ctx.lineWidth = 1.5;
        if (pts.length < 3) {
          const c = centroid(pts);
          const spread =
            pts.length === 2 ? Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y) / 2 : 0;
          ctx.beginPath();
          ctx.arc(c.x, c.y, spread + HULL_PAD, 0, Math.PI * 2);
          ctx.fill();
          ctx.stroke();
          continue;
        }
        const poly = padHull(convexHull(pts), HULL_PAD);
        if (poly.length < 3) continue;
        ctx.beginPath();
        ctx.moveTo(poly[0].x, poly[0].y);
        for (let i = 1; i < poly.length; i++) ctx.lineTo(poly[i].x, poly[i].y);
        ctx.closePath();
        ctx.fill();
        ctx.stroke();
      }
    };
    sigma.on("afterRender", drawHulls);

    return () => {
      stopLayout(); // before sigma: the worker writes through the graph it reads
      sigma.kill();
      sigmaRef.current = null;
      graphRef.current = null;
    };
  }, [data]);

  // Restyle (no rebuild) when selection / filters / drift / layers change. The
  // refresh re-runs the reducers (overlap edges) and fires `afterRender`, which
  // redraws the hulls against the new toggle state.
  useEffect(() => {
    selectedRef.current = selectedId;
    visibleRef.current = visibleTypes;
    driftRef.current = driftBySlug;
    showOverlapRef.current = showOverlap;
    showHullsRef.current = showHulls;
    sigmaRef.current?.refresh({ skipIndexation: true });
  }, [selectedId, visibleTypes, driftBySlug, showOverlap, showHulls]);

  // Code neighborhood (COD-14): inject/remove the transient code node and its
  // edges to citing pages, then isolate that neighborhood and fit the camera.
  useEffect(() => {
    const sigma = sigmaRef.current;
    const g = graphRef.current;
    if (!sigma || !g) return;

    if (g.hasNode(CODE_NODE_ID)) g.dropNode(CODE_NODE_ID); // also drops its edges

    if (!focusedFile) {
      fileFocusRef.current = null;
      sigma.refresh({ skipIndexation: true });
      return;
    }

    const present = focusedFile.pageIds.filter((id) => g.hasNode(id));
    let cx = 0;
    let cy = 0;
    for (const id of present) {
      cx += g.getNodeAttribute(id, "x") as number;
      cy += g.getNodeAttribute(id, "y") as number;
    }
    const n = present.length || 1;
    g.addNode(CODE_NODE_ID, {
      label: basename(focusedFile.path),
      color: CODE_COLOR,
      size: 11,
      x: cx / n,
      y: cy / n,
      ringColor: "#000000",
      ringSize: 0,
    });
    for (const id of present) {
      g.addEdgeWithKey(`${CODE_EDGE_PREFIX}${id}`, CODE_NODE_ID, id, {
        color: CODE_COLOR,
        size: 1.5,
      });
    }
    fileFocusRef.current = new Set([CODE_NODE_ID, ...present]);
    sigma.refresh();

    try {
      const d = sigma.getNodeDisplayData(CODE_NODE_ID);
      if (d) {
        sigma.getCamera().animate({ x: d.x, y: d.y, ratio: 0.7 }, { duration: 400 });
      }
    } catch {
      // ignore
    }

    return () => {
      const gg = graphRef.current;
      if (gg?.hasNode(CODE_NODE_ID)) gg.dropNode(CODE_NODE_ID);
    };
  }, [focusedFile]);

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

  return (
    // `isolate` contains the z-0/z-10 below in their own stacking context, so
    // the sigma canvas can't paint over GraphView's control panels (which would
    // swallow their clicks — the hull/canvas layering must stay local).
    <div className="relative isolate h-full w-full">
      {/* Community hulls (COD-13) paint behind the sigma canvases. */}
      <canvas ref={hullCanvasRef} className="pointer-events-none absolute inset-0 z-0" />
      <div ref={containerRef} className="absolute inset-0 z-10" />
    </div>
  );
}
