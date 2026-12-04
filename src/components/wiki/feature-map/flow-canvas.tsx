import type { FlowLayout, Point, Rect } from "@/lib/util/flow-layout";

/** How an arrow or a box stands while a Feature is selected: on its path, faded, or neither. */
export type FlowEmphasis = "lit" | "faded" | "plain";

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

/** Where a box or a label goes, as an inline style over the canvas. */
export function placed(rect: Rect): React.CSSProperties {
  return { position: "absolute", left: rect.x, top: rect.y, width: rect.width, height: rect.height };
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

/** The route, its last leg stopped short so the line ends under the arrowhead, not past it. */
function route(points: readonly Point[]): string {
  const end = points.at(-1)!;
  const before = points.at(-2) ?? end;
  const length = Math.hypot(end.x - before.x, end.y - before.y) || 1;
  const short = {
    x: end.x - ((end.x - before.x) / length) * (ARROW_HEAD - 1),
    y: end.y - ((end.y - before.y) / length) * (ARROW_HEAD - 1),
  };
  return [...points.slice(0, -1), short].map(({ x, y }, index) => `${index === 0 ? "M" : "L"}${x} ${y}`).join(" ");
}

const DASHES = { dashed: "5 4", dotted: "1.5 3", "dash-dot": "8 3 1.5 3" } as const;

const STROKE: Record<FlowEmphasis, string> = {
  lit: "stroke-primary fill-primary",
  plain: "stroke-muted-foreground/70 fill-muted-foreground/70",
  faded: "stroke-muted-foreground/25 fill-muted-foreground/25",
};

/** A Connection's line, in the colour of the External boxes it most often reaches. */
const CONNECTION_STROKE = "stroke-sky-700/80 fill-sky-700/80 dark:stroke-sky-300/80 dark:fill-sky-300/80";

/**
 * A laid-out flow diagram: the arrows drawn in one SVG under the boxes,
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
  children,
}: {
  layout: FlowLayout;
  arrows: readonly CanvasArrow[];
  /** What the diagram shows, for the scrollable frame's name. */
  label: string;
  children: React.ReactNode;
}) {
  return (
    <div
      role="group"
      aria-label={label}
      data-flow-diagram
      className="max-w-full overflow-x-auto overflow-y-hidden rounded-xl border border-border bg-card/40 p-3"
    >
      <div className="relative" style={{ width: layout.width, height: layout.height }}>
        <svg
          aria-hidden
          width={layout.width}
          height={layout.height}
          className="pointer-events-none absolute inset-0 overflow-visible"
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
