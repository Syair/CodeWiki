import type { FeatureRelationKind } from "@/lib/wiki/feature-map/relations";
import type { Path, Point, Size } from "./map-layout";

/*
 * One layer of the Feature map has one set of nodes in the document and two
 * ways to lay them out. Where the view is wide enough the nodes are placed
 * on a drawing, over the lines between them. Where it is not, the same nodes
 * are a list, in the same order. The switch is a container query, so it
 * follows the room the map has and not the window, and no node is in the
 * document twice: a keyboard and a screen reader meet each one once.
 *
 * `@2xl` is the width the drawing starts at, measured on the container the
 * Feature map view declares ({@link MAP_CONTAINER}). A drawing wider than its
 * view scrolls sideways inside its own box.
 */

/** The element whose width decides between the drawing and the list. Every `@2xl` below reads it. */
export const MAP_CONTAINER = "@container";

/** A node's place, as custom properties that only the drawn form reads. */
export function placeAt(centre: Point, size: Size): React.CSSProperties {
  return {
    "--x": `${centre.x - size.w / 2}px`,
    "--y": `${centre.y - size.h / 2}px`,
    "--w": `${size.w}px`,
    "--h": `${size.h}px`,
  } as React.CSSProperties;
}

/** Takes the place {@link placeAt} gives, where the layer is drawn. */
export const PLACED =
  "@2xl:absolute @2xl:left-[var(--x)] @2xl:top-[var(--y)] @2xl:h-[var(--h)] @2xl:w-[var(--w)]";

/** A list of nodes: rows where the layer is a list, nothing of its own where it is drawn. */
export const NODE_LIST =
  "divide-y divide-border overflow-hidden rounded-lg border border-border @2xl:divide-y-0 @2xl:overflow-visible @2xl:rounded-none @2xl:border-0";

/** A node's link: a row of the list, a box on the drawing. */
export const NODE_LINK =
  "relative block px-3 py-2.5 text-sm transition-colors hover:bg-primary/5 focus-visible:bg-primary/5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring " +
  "@2xl:flex @2xl:h-full @2xl:flex-col @2xl:justify-center @2xl:rounded-lg @2xl:border @2xl:border-border @2xl:bg-card @2xl:px-2.5 @2xl:py-1.5 @2xl:shadow-sm @2xl:hover:border-foreground/40 @2xl:hover:bg-muted @2xl:focus-visible:bg-muted";

/** Said in words where the layer is a list, and to a screen reader where it is drawn. */
export const LIST_ONLY = "@2xl:sr-only";

export type DrawnLine = Path & {
  /** The stroke: its colour class, its width, and a dash pattern for a broken line. */
  className: string;
  width: number;
  dash?: string;
};

/** How a relation of each kind is drawn, strongest first: the line of a layer shows its kind without a label. */
export const LINE_OF_KIND: Record<FeatureRelationKind, Pick<DrawnLine, "className" | "width" | "dash">> = {
  "state-chart": { className: "stroke-primary", width: 2.25 },
  page: { className: "stroke-foreground/50", width: 1.5 },
  "source-file": { className: "stroke-muted-foreground/70", width: 1.25, dash: "4 4" },
};

/** What a relation of each kind is, as a reader is told it. */
export const KIND_WORDS: Record<FeatureRelationKind, string> = {
  "state-chart": "same State chart",
  page: "same Page",
  "source-file": "same source file",
};

/**
 * The frame of one layer: the lines, drawn under the nodes, and the nodes
 * the caller places. The lines are a picture of what each node also says in
 * words, so they are hidden from a screen reader.
 */
export function Drawing({
  width,
  height,
  lines,
  children,
}: {
  width: number;
  height: number;
  lines: readonly DrawnLine[];
  children: React.ReactNode;
}) {
  return (
    <div className="@2xl:overflow-x-auto @2xl:pb-2">
      <div
        data-map-drawing
        className="relative @2xl:mx-auto @2xl:h-[var(--map-h)] @2xl:w-[var(--map-w)]"
        style={{ "--map-w": `${width}px`, "--map-h": `${height}px` } as React.CSSProperties}
      >
        <svg
          aria-hidden
          data-map-lines
          width={width}
          height={height}
          viewBox={`0 0 ${width} ${height}`}
          className="pointer-events-none absolute inset-0 hidden @2xl:block"
        >
          {lines.map(({ from, to, via, d, className, width: strokeWidth, dash }, index) => (
            <path
              key={index}
              d={d ?? [`M${from.x} ${from.y}`, via ? `Q${via.x} ${via.y}` : "L", `${to.x} ${to.y}`].join(" ")}
              fill="none"
              strokeLinejoin="round"
              className={className}
              strokeWidth={strokeWidth}
              strokeDasharray={dash}
              strokeLinecap="round"
            />
          ))}
        </svg>
        {children}
      </div>
    </div>
  );
}

/** A sample of one line, for a legend. */
export function LineSample({ kind }: { kind: FeatureRelationKind }) {
  const { className, width, dash } = LINE_OF_KIND[kind];
  return (
    <svg aria-hidden width={28} height={8} className="shrink-0">
      <line x1={1} y1={4} x2={27} y2={4} className={className} strokeWidth={width} strokeDasharray={dash} strokeLinecap="round" />
    </svg>
  );
}
