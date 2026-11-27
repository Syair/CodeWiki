/**
 * A State chart's diagram, as Mermaid flowchart text derived from the model.
 *
 * The model is the only source: nobody writes this text, so the diagram, the
 * transition table and the search text cannot disagree. A flowchart and not
 * Mermaid's own state diagram, because one edge of a flowchart can be styled
 * by its index, which is how a focused transition is marked.
 *
 * Nodes and edges are named by the ids the author wrote. A state's label is
 * a sentence about what the user sees and would not fit in a box, and the id
 * is what a URL names (`?state=<id>`), so the diagram and a link agree on
 * what a state is called. Ids are lowercase words joined by hyphens
 * (`hasStateChartIdFormat`), which is why they need no escaping here.
 */

import type { StateChartModel } from "./state-chart";

/** The state or transition to mark. An id the model does not hold marks nothing. */
type DiagramFocus = { kind: "state" | "transition"; id: string };

/** Visible on the light and the dark palette alike. */
const FOCUS_COLOUR = "#d97706";

/**
 * Transitions and states whose evidence the owner Page judges Stale or
 * Broken. Said in the text of the node or the arrow, and coloured too, so a
 * mark never rests on colour alone.
 */
export type DiagramMarks = {
  transitions: Readonly<Record<string, "stale" | "broken">>;
  states: Readonly<Record<string, "stale" | "broken">>;
};

const MARK_WORD = { stale: "Stale", broken: "Broken" } as const;
const MARK_COLOUR = { stale: "#ca8a04", broken: "#e11d48" } as const;

/** What the node shapes mean, for the legend beside the diagram. */
export const STATE_CHART_DIAGRAM_LEGEND: readonly string[] = [
  "A box is a state the user can act in.",
  "A dashed, rounded box is a state where the app is working and the user waits.",
  "A double circle is a state where the task is over.",
  "The dot points at the state the task starts in.",
];

/** The legend line for marks, shown only when the diagram has some. */
export const STATE_CHART_MARK_LEGEND =
  "A state or an arrow that says Stale or Broken rests on evidence its owner Page judges Stale or Broken.";

export function stateChartDiagram(
  model: StateChartModel,
  focus: DiagramFocus | null = null,
  marks: DiagramMarks | null = null,
): string {
  const node = new Map(model.states.map((state, index) => [state.id, `s${index}`]));
  const lines = ["flowchart TD", '  start_((" "))'];

  for (const state of model.states) {
    const name = node.get(state.id);
    const mark = marks?.states[state.id];
    const text = `"${state.id}${mark ? ` · ${MARK_WORD[mark]}` : ""}"`;
    lines.push(
      state.kind === "final"
        ? `  ${name}(((${text})))`
        : state.kind === "waiting"
          ? `  ${name}([${text}])`
          : `  ${name}[${text}]`,
    );
  }

  // Edge 0. Every later edge's index is its position in `edges` plus one.
  lines.push(`  start_ --> ${node.get(model.initial)}`);

  // Transitions between the same two states share one edge: a chart with
  // forty transitions would otherwise be forty arrows nobody can follow. The
  // table lists each one.
  const edges = new Map<string, { from: string; to: string; ids: string[] }>();
  for (const { id, from, to } of model.transitions) {
    const key = `${from} ${to}`;
    const edge = edges.get(key) ?? { from, to, ids: [] };
    edge.ids.push(id);
    edges.set(key, edge);
  }
  const focusedEdges: number[] = [];
  const markedEdges: [index: number, mark: "stale" | "broken"][] = [];
  [...edges.values()].forEach((edge, index) => {
    const edgeMarks = edge.ids.flatMap((id) => (marks?.transitions[id] ? [marks.transitions[id]] : []));
    // An arrow shared by several transitions reads the worst of them and says how many it concerns.
    const mark = edgeMarks.includes("broken") ? "broken" : edgeMarks.length > 0 ? "stale" : null;
    const base = edge.ids.length === 1 ? edge.ids[0] : `${edge.ids.length} transitions`;
    const label = !mark
      ? base
      : edge.ids.length === 1
        ? `${base} · ${MARK_WORD[mark]}`
        : `${base} · ${MARK_WORD[mark]} (${edgeMarks.length} of ${edge.ids.length})`;
    lines.push(`  ${node.get(edge.from)} -->|"${label}"| ${node.get(edge.to)}`);
    if (mark) markedEdges.push([index + 1, mark]);
    if (focus?.kind === "transition" && edge.ids.includes(focus.id)) focusedEdges.push(index + 1);
  });

  lines.push("  style start_ fill:#64748b,stroke:#64748b");
  const waiting = model.states.filter((state) => state.kind === "waiting");
  if (waiting.length > 0) {
    lines.push("  classDef waiting stroke-dasharray:5 4");
    lines.push(`  class ${waiting.map((state) => node.get(state.id)).join(",")} waiting`);
  }
  for (const mark of ["stale", "broken"] as const) {
    const ids = model.states.filter((state) => marks?.states[state.id] === mark);
    if (ids.length === 0) continue;
    lines.push(`  classDef ${mark} stroke:${MARK_COLOUR[mark]},stroke-width:2px`);
    lines.push(`  class ${ids.map((state) => node.get(state.id)).join(",")} ${mark}`);
  }
  for (const [index, mark] of markedEdges) {
    lines.push(`  linkStyle ${index} stroke:${MARK_COLOUR[mark]},stroke-width:2px`);
  }
  // The focus is drawn last, so it wins over a mark where both apply.
  const focusedState = focus?.kind === "state" ? node.get(focus.id) : undefined;
  if (focusedState) {
    lines.push(`  classDef focus stroke:${FOCUS_COLOUR},stroke-width:3px`);
    lines.push(`  class ${focusedState} focus`);
  }
  for (const index of focusedEdges) {
    lines.push(`  linkStyle ${index} stroke:${FOCUS_COLOUR},stroke-width:3px`);
  }
  return lines.join("\n");
}
