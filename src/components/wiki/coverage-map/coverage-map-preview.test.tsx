import { afterEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type {
  CoverageMapNode,
  CoverageMapView,
} from "@/lib/wiki/coverage/coverage-map";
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
  snapshotToken: "snapshot-old",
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

describe("CoverageMapPreview snapshot handoff", () => {
  afterEach(() => vi.unstubAllGlobals());

  /** Every level request answers the same level under a replacement token. */
  function stubReplacingServer() {
    const fetchMock = vi.fn<(input: RequestInfo | URL) => Promise<Response>>(
      async () =>
        new Response(JSON.stringify({ ...VIEW, snapshotToken: "snapshot-new" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );
    vi.stubGlobal("fetch", fetchMock);
    return { fetchMock, url: (call: number) => String(fetchMock.mock.calls[call]?.[0]) };
  }

  it("forwards the current token and adopts a replacement returned by the server", async () => {
    const { fetchMock, url } = stubReplacingServer();
    render(<CoverageMapPreview initialView={VIEW} />);

    fireEvent.click(screen.getByRole("button", { name: /Wiki domain/ }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(url(0)).toContain("snapshot=snapshot-old");

    // Opening the same node again uses the replacement token returned by the
    // first response, proving expiry recovery can continue the session.
    // Wait for the first level to land (it adds a step back) and the busy
    // overlay to clear, rather than for a guessed duration: a click while a
    // level is still opening is ignored.
    await screen.findByRole("button", { name: "Back one map level" });
    await waitFor(() => expect(screen.queryByText(/calculating the next bounded level/)).toBeNull());
    fireEvent.click(screen.getByRole("button", { name: /Wiki domain/ }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(url(1)).toContain("snapshot=snapshot-new");
  });

  it("never shows a level as ready before it is installed", async () => {
    // The busy overlay is what tells a reader the map is still opening, and
    // the click guard reads the same flag. Cleared in a commit of its own,
    // ahead of the transition that installs the level, it left a frame where
    // the map looked ready while it still held the previous level and its
    // expired token: a click there reopened the old level with that token.
    // Every DOM commit is recorded as it lands, so the frame cannot slip
    // between two polls.
    stubReplacingServer();
    const { container } = render(<CoverageMapPreview initialView={VIEW} />);
    const frames: { opening: boolean; installed: boolean }[] = [];
    const observer = new MutationObserver(() =>
      frames.push({
        opening: (container.textContent ?? "").includes("calculating the next bounded level"),
        installed: container.querySelector("[aria-label='Back one map level']") !== null,
      }),
    );
    observer.observe(container, { childList: true, subtree: true, characterData: true });

    fireEvent.click(screen.getByRole("button", { name: /Wiki domain/ }));
    await screen.findByRole("button", { name: "Back one map level" });
    await waitFor(() => expect(screen.queryByText(/calculating the next bounded level/)).toBeNull());
    observer.disconnect();

    const opened = frames.findIndex((frame) => frame.opening);
    expect(opened).toBeGreaterThanOrEqual(0);
    const firstReady = frames.slice(opened).find((frame) => !frame.opening);
    expect(firstReady).toEqual({ opening: false, installed: true });
  });
});
