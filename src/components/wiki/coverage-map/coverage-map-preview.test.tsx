import { describe, expect, it } from "vitest";
import { act, render, screen } from "@testing-library/react";
import type {
  CoverageMapNode,
  CoverageMapView,
} from "@/lib/wiki/coverage-map";
import { CoverageMapPreview } from "./coverage-map-preview";

function node(over: Partial<CoverageMapNode> & { id: string }): CoverageMapNode {
  return {
    parentId: null,
    kind: "area",
    title: "Wiki domain",
    subtitle: "3 unmapped, 9 documented",
    fileCount: 12,
    counts: { documented: 9, mapped: 0, unmapped: 3 },
    degree: 4,
    navigable: true,
    path: null,
    areaTitle: null,
    areaUrl: null,
    planUrl: null,
    documentedBy: [],
    ...over,
  };
}

const VIEW: CoverageMapView = {
  level: "repository",
  focusId: null,
  title: "Repository",
  description: "Every file, grouped by Area.",
  totals: { documented: 9, mapped: 0, unmapped: 3, files: 12 },
  nodes: [
    node({ id: "area:wiki" }),
    node({
      id: "file:src/lib/wiki/read.ts",
      kind: "file",
      title: "read.ts",
      subtitle: "documented",
      navigable: false,
      path: "src/lib/wiki/read.ts",
      fileCount: 1,
      counts: { documented: 1, mapped: 0, unmapped: 0 },
    }),
  ],
  edges: [{ source: "area:wiki", target: "file:src/lib/wiki/read.ts", weight: 2 }],
};

/** The focusable node groups, in render order. */
function mapNodes(): HTMLElement[] {
  return screen.getAllByRole("button", { name: /Wiki domain|read\.ts/ });
}

/**
 * Move focus for real. The indicator is driven by the node's own focus/blur, so
 * a synthetic `fireEvent.focus` would prove nothing about whether focus can
 * actually land on an SVG `<g>` — which is the part that would break the whole
 * affordance. Wrapped in `act` because the resulting setState has to flush
 * before the assertion reads the DOM.
 */
function focus(el: HTMLElement): void {
  act(() => {
    el.focus();
  });
}

/**
 * Map nodes are focusable `<g>` elements that turn the browser's own focus ring
 * off (`outline-none`), so a keyboard user tabbing a forty-node map had no way
 * to tell where they were (AUD-005). The replacement is drawn inside the SVG,
 * which means it is React state and can regress silently: these pin that a
 * focused node grows an indicator and an unfocused one has none.
 */
describe("CoverageMapPreview node focus", () => {
  it("draws a focus indicator on the focused node only", () => {
    render(<CoverageMapPreview initialView={VIEW} />);
    const [group, file] = mapNodes();

    expect(group!.querySelector("[stroke-dasharray]")).toBeNull();
    expect(file!.querySelector("[stroke-dasharray]")).toBeNull();

    focus(group!);

    expect(group!.querySelector("[stroke-dasharray]")).not.toBeNull();
    expect(file!.querySelector("[stroke-dasharray]")).toBeNull();
  });

  it("draws one for a file node too, not just a group", () => {
    // The two kinds render completely different shapes, so each needs its own
    // indicator: a ring drawn only for the rect branch would leave every file
    // node in the map with no focus affordance at all.
    render(<CoverageMapPreview initialView={VIEW} />);
    const file = mapNodes()[1]!;

    focus(file);

    expect(file.querySelector("circle[stroke-dasharray]")).not.toBeNull();
  });

  it("drops the indicator when focus leaves", () => {
    render(<CoverageMapPreview initialView={VIEW} />);
    const [group, file] = mapNodes();

    focus(group!);
    focus(file!);

    expect(group!.querySelector("[stroke-dasharray]")).toBeNull();
    expect(file!.querySelector("[stroke-dasharray]")).not.toBeNull();
  });

  it("keeps the focus indicator distinct from the selection ring", () => {
    // Both are rings around the same node. If focus reused the selection style,
    // a keyboard user could not tell "I am here" from "this one is open".
    render(<CoverageMapPreview initialView={VIEW} />);
    const file = mapNodes()[1]!;

    focus(file);
    const indicator = file.querySelector("[stroke-dasharray]")!;

    expect(indicator.getAttribute("stroke")).toBe("currentColor");
    expect(indicator).toHaveClass("text-ring");
  });
});
