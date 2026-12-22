import type { FlowLayout, Point, Rect } from "@/lib/util/flow-layout";

/** How an arrow or a box stands while a Feature is selected: on its path, faded, or neither. */
export type FlowEmphasis = "lit" | "faded" | "plain";

// Leave room for a three-column flow at its native size. The reader can
// resize the sidebar, so the available map width decides when to stack.
export const FLOW_COLUMNS =
  "@min-[60rem]:gap-3 @min-[64rem]:gap-4 @min-[60rem]:grid-cols-[minmax(0,1fr)_clamp(18rem,calc(100%_-_42.25rem),22.75rem)]";
export const FLOW_PANE =
  "hidden min-w-0 md:block @min-[60rem]:sticky @min-[60rem]:top-3 @min-[60rem]:max-h-[calc(100dvh-5rem)] @min-[60rem]:overflow-y-auto";

/** One arrow to draw: its id in the layout, how it stands, and the facts the tests and the styles read. */
export type CanvasArrow = {
  id: string;
  emphasis: FlowEmphasis;
  /** How the line is drawn when it is not solid, so two kinds of arrow on one diagram read apart. */
  line?: "dashed" | "dotted" | "dash-dot";
  /** A colour of its own while it is not lit, for a kind of arrow that a pattern alone does not set apart. */
  tone?: "connection";
  data?: Record<`data-${string}`, string>;
};

/** Where a box or a label goes, as an inline style over the canvas, above every arrow. */
export function placed(rect: Rect): React.CSSProperties {
  return { position: "absolute", left: rect.x, top: rect.y, width: rect.width, height: rect.height, zIndex: 2 };
}

/**
 * Where a frame of boxes goes: under the arrows, which cross its ground, while
 * the boxes placed in it stay above them. It has no layer of its own, since
 * one would hold its boxes under the arrows too.
 */
export function placedFrame(rect: Rect): React.CSSProperties {
  return { ...placed(rect), zIndex: "auto" };
}

const ARROW_HEAD = 7;

/** The arrowhead at the route's last point, pointing along its last leg. */
function head(points: readonly Point[]): string {
  const end = points.at(-1)!;
  const before = points.at(-2) ?? end;
  const [dx, dy] = [end.x - before.x, end.y - before.y];
  const length = Math.hypot(dx, dy) || 1;
  const [ux, uy] = [dx / length, dy / length];
  const back = { x: end.x - ux * ARROW_HEAD, y: end.y - uy * ARROW_HEAD };
  const side = { x: -uy * (ARROW_HEAD / 2), y: ux * (ARROW_HEAD / 2) };
  return [end, { x: back.x + side.x, y: back.y + side.y }, { x: back.x - side.x, y: back.y - side.y }]
    .map(({ x, y }) => `${x},${y}`)
    .join(" ");
}

const CORNER = 8;

/** The point `distance` along the way from one point to another. */
function towards(from: Point, to: Point, distance: number): Point {
  const length = Math.hypot(to.x - from.x, to.y - from.y) || 1;
  return { x: from.x + ((to.x - from.x) / length) * distance, y: from.y + ((to.y - from.y) / length) * distance };
}

/**
 * The route, its last leg stopped short so the line ends under the arrowhead,
 * not past it. Each bend is rounded, by half its shorter leg at most, so an
 * eye following one line through a bundle of parallel ones does not jump to
 * its neighbour at the corner.
 */
function route(points: readonly Point[]): string {
  const end = points.at(-1)!;
  const before = points.at(-2) ?? end;
  const length = Math.hypot(end.x - before.x, end.y - before.y);
  const line = [...points.slice(0, -1), towards(before, end, length - (ARROW_HEAD - 1))];
  return line
    .map((point, index) => {
      if (index === 0) return `M${point.x} ${point.y}`;
      const next = line[index + 1];
      if (!next) return `L${point.x} ${point.y}`;
      const previous = line[index - 1]!;
      const legs = [previous, next].map((other) => Math.hypot(other.x - point.x, other.y - point.y));
      const radius = Math.min(CORNER, ...legs.map((leg) => leg / 2));
      const [enter, leave] = [towards(point, previous, radius), towards(point, next, radius)];
      return `L${enter.x} ${enter.y} Q${point.x} ${point.y} ${leave.x} ${leave.y}`;
    })
    .join(" ");
}

/** The pattern each kind of line that is not solid is drawn with, here and in a legend. */
export const DASHES = { dashed: "5 4", dotted: "1.5 3", "dash-dot": "8 3 1.5 3" } as const;

const STROKE: Record<FlowEmphasis, string> = {
  lit: "stroke-primary fill-primary",
  plain: "stroke-flow-line fill-flow-line",
  faded: "stroke-muted-foreground/25 fill-muted-foreground/25",
};

/** A Connection's line, in the colour of the External boxes it most often reaches. */
const CONNECTION_STROKE = "stroke-sky-700/80 fill-sky-700/80 dark:stroke-sky-300/80 dark:fill-sky-300/80";

/**
 * A laid-out flow diagram: the arrows drawn in one SVG under the boxes and over their frames,
 * and the boxes and labels the caller places over it with {@link placed}.
 * The SVG is a picture of what the boxes and labels already say in words,
 * so it is hidden from assistive technology; each arrow's sentence is the
 * caller's to give. Wider than its column, it scrolls sideways inside its
 * own frame and never pushes the page.
 */
export function FlowCanvas({
  layout,
  arrows,
  label,
  selectable = false,
  children,
}: {
  layout: FlowLayout;
  arrows: readonly CanvasArrow[];
  /** What the diagram shows, for the scrollable frame's name. */
  label: string;
  /** A Feature can open beside this canvas, including on diagrams many screens tall. */
  selectable?: boolean;
  children: React.ReactNode;
}) {
  return (
    <div
      role="group"
      aria-label={label}
      data-flow-diagram
      className={`max-w-full rounded-xl border border-border bg-canvas bg-[radial-gradient(var(--canvas-dot)_1px,transparent_1px)] bg-[size:20px_20px] p-4 ${selectable
        ? "[view-transition-name:fm-flow] max-h-[max(15rem,calc(100dvh-22rem))] overflow-auto @min-[60rem]:max-h-[max(15rem,calc(100dvh-16rem))]"
        : "overflow-x-auto overflow-y-hidden"}`}
    >
      <div className="relative isolate mx-auto" style={{ width: layout.width, height: layout.height }}>
        <svg
          aria-hidden
          width={layout.width}
          height={layout.height}
          className="pointer-events-none absolute inset-0 z-[1] overflow-visible"
        >
          {arrows.map((arrow) => {
            const points = layout.arrows[arrow.id]?.points ?? [];
            if (points.length < 2) return null;
            return (
              <g
                key={arrow.id}
                data-flow-arrow={arrow.id}
                data-emphasis={arrow.emphasis}
                {...arrow.data}
                className={arrow.tone === "connection" && arrow.emphasis === "plain" ? CONNECTION_STROKE : STROKE[arrow.emphasis]}
              >
                <path
                  d={route(points)}
                  fill="none"
                  strokeWidth={arrow.emphasis === "lit" ? 2 : 1.5}
                  strokeDasharray={arrow.line ? DASHES[arrow.line] : undefined}
                  className="transition-[stroke] duration-150"
                />
                <polygon points={head(points)} stroke="none" />
              </g>
            );
          })}
        </svg>
        {children}
      </div>
    </div>
  );
}

/**
 * A box's classes for how it stands. A faded box steps back by its colours
 * and never by opacity, so its words keep their contrast.
 */
export const BOX_EMPHASIS: Record<FlowEmphasis | "selected", string> = {
  selected: "border-primary bg-primary/10 ring-2 ring-primary",
  lit: "border-primary/70 bg-card",
  plain: "border-border bg-card",
  faded: "border-border/50 bg-transparent text-muted-foreground shadow-none",
};
