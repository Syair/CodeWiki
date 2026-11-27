import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { stateChartPage } from "@/test/state-chart-page";
import { checkPageRenderability } from "./renderability";
import type { StateChartModel } from "./state-chart";
import { stateChartDiagram } from "./state-chart-diagram";

async function chartsOf(source: string): Promise<readonly StateChartModel[]> {
  const result = await checkPageRenderability(source);
  if (!result.ok) throw new Error(result.errors.join("\n"));
  return result.stateCharts;
}

/** Whether the reader's Mermaid grammar accepts `chart`, asked the way a Page's own diagram is. */
async function mermaidAccepts(chart: string): Promise<boolean> {
  const page = `---\ntitle: Diagram\ntype: module\ngenerated_at_sha: abc123\n---\n\n<Mermaid chart={\`${chart}\`} />\n`;
  return (await checkPageRenderability(page)).ok;
}

describe("stateChartDiagram", () => {
  it("draws every state by its id, shaped by its kind, with the dot on the initial state", async () => {
    const [model] = await chartsOf(stateChartPage());

    expect(stateChartDiagram(model).split("\n")).toEqual([
      "flowchart TD",
      '  start_((" "))',
      '  s0["form"]',
      '  s1(["checking"])',
      '  s2((("signed-in")))',
      "  start_ --> s0",
      '  s0 -->|"submit"| s1',
      '  s1 -->|"accept"| s2',
      '  s1 -->|"reject"| s0',
      "  style start_ fill:#64748b,stroke:#64748b",
      "  classDef waiting stroke-dasharray:5 4",
      "  class s1 waiting",
    ]);
  });

  it("marks the focused state", async () => {
    const [model] = await chartsOf(stateChartPage());
    const lines = stateChartDiagram(model, { kind: "state", id: "checking" }).split("\n");

    expect(lines).toContain("  class s1 focus");
    expect(lines.some((line) => line.startsWith("  linkStyle"))).toBe(false);
  });

  it("marks the edge of the focused transition, counting the start edge", async () => {
    const [model] = await chartsOf(stateChartPage());
    const lines = stateChartDiagram(model, { kind: "transition", id: "reject" }).split("\n");

    expect(lines.filter((line) => line.startsWith("  linkStyle"))).toEqual([
      "  linkStyle 3 stroke:#d97706,stroke-width:3px",
    ]);
    expect(lines.some((line) => line.endsWith(" focus"))).toBe(false);
  });

  it("marks nothing for an id the chart does not hold", async () => {
    const [model] = await chartsOf(stateChartPage());
    expect(stateChartDiagram(model, { kind: "state", id: "nowhere" })).toBe(stateChartDiagram(model));
    expect(stateChartDiagram(model, { kind: "transition", id: "nothing" })).toBe(
      stateChartDiagram(model),
    );
  });

  it("draws transitions between the same two states as one edge that says how many", () => {
    const model = {
      initial: "a",
      states: [
        { id: "a", label: "A", kind: "ready" },
        { id: "b", label: "B", kind: "ready" },
      ],
      transitions: [
        { id: "go", from: "a", to: "b" },
        { id: "go-again", from: "a", to: "b" },
        { id: "back", from: "b", to: "a" },
      ],
    } as unknown as StateChartModel;

    const lines = stateChartDiagram(model, { kind: "transition", id: "go-again" }).split("\n");
    expect(lines).toContain('  s0 -->|"2 transitions"| s1');
    expect(lines).toContain('  s1 -->|"back"| s0');
    // The shared edge is edge 1, after the start edge.
    expect(lines).toContain("  linkStyle 1 stroke:#d97706,stroke-width:3px");
  });

  it("says Stale or Broken on a marked state and arrow, and colours them", async () => {
    const [model] = await chartsOf(stateChartPage());
    const lines = stateChartDiagram(model, null, {
      transitions: { submit: "stale", reject: "broken" },
      states: { form: "broken", checking: "broken" },
    }).split("\n");

    expect(lines).toContain('  s0["form · Broken"]');
    expect(lines).toContain('  s1(["checking · Broken"])');
    expect(lines).toContain('  s2((("signed-in")))');
    expect(lines).toContain('  s0 -->|"submit · Stale"| s1');
    expect(lines).toContain('  s1 -->|"accept"| s2');
    expect(lines).toContain('  s1 -->|"reject · Broken"| s0');
    expect(lines).toContain("  class s0,s1 broken");
    expect(lines).toContain("  linkStyle 1 stroke:#ca8a04,stroke-width:2px");
    expect(lines).toContain("  linkStyle 3 stroke:#e11d48,stroke-width:2px");
  });

  it("marks a shared arrow with the worst of its transitions and how many it concerns", () => {
    const model = {
      initial: "a",
      states: [
        { id: "a", label: "A", kind: "ready" },
        { id: "b", label: "B", kind: "ready" },
      ],
      transitions: [
        { id: "go", from: "a", to: "b" },
        { id: "go-again", from: "a", to: "b" },
        { id: "go-later", from: "a", to: "b" },
      ],
    } as unknown as StateChartModel;
    const lines = stateChartDiagram(model, null, {
      transitions: { go: "stale", "go-later": "broken" },
      states: {},
    }).split("\n");
    expect(lines).toContain('  s0 -->|"3 transitions · Broken (2 of 3)"| s1');
  });

  it("draws the focus over a mark where both apply", async () => {
    const [model] = await chartsOf(stateChartPage());
    const lines = stateChartDiagram(model, { kind: "transition", id: "submit" }, {
      transitions: { submit: "stale" },
      states: {},
    }).split("\n");
    const styles = lines.filter((line) => line.startsWith("  linkStyle 1 "));
    expect(styles.at(-1)).toBe("  linkStyle 1 stroke:#d97706,stroke-width:3px");
  });

  it("is a diagram the reader's Mermaid grammar accepts, focus and marks included", async () => {
    const [model] = await chartsOf(stateChartPage());
    expect(
      await mermaidAccepts(
        stateChartDiagram(model, { kind: "state", id: "form" }, {
          transitions: { submit: "stale", reject: "broken" },
          states: { form: "broken", checking: "broken" },
        }),
      ),
    ).toBe(true);
  });

  it("is a diagram the reader's Mermaid grammar accepts, focus included", async () => {
    const [model] = await chartsOf(stateChartPage());
    expect(await mermaidAccepts(stateChartDiagram(model))).toBe(true);
    expect(await mermaidAccepts(stateChartDiagram(model, { kind: "state", id: "form" }))).toBe(true);
    expect(await mermaidAccepts(stateChartDiagram(model, { kind: "transition", id: "accept" }))).toBe(
      true,
    );
  });

  it("draws the committed Planning run chart", async () => {
    const source = await readFile(
      join(process.cwd(), ".codewiki", "planning-run-user-states.mdx"),
      "utf8",
    );
    const model = (await chartsOf(source)).find((chart) => chart.id === "planning-run");
    expect(model).toBeDefined();
    const diagram = stateChartDiagram(model!, { kind: "state", id: model!.initial });

    for (const state of model!.states) expect(diagram).toContain(`"${state.id}"`);
    expect(await mermaidAccepts(diagram)).toBe(true);
  });
});
