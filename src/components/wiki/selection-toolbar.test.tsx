import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useRef } from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";

const run = vi.fn();
vi.mock("next/navigation", () => ({ usePathname: () => "/wiki", useRouter: () => ({ refresh: () => {} }) }));
vi.mock("./use-generation", () => ({
  useGeneration: () => ({ run, progress: { phase: "idle" } }),
}));

import { SelectionToolbar } from "./selection-toolbar";

function Article() {
  const ref = useRef<HTMLDivElement>(null);
  return (
    <>
      <div ref={ref}>
        <p>The drift engine hashes every cited symbol.</p>
      </div>
      <SelectionToolbar contentRef={ref} parentId={null} />
    </>
  );
}

/**
 * Select the article's text the way a reader's drag would, end the gesture,
 * and let the debounced `selectionchange` settle so it cannot re-open the
 * toolbar over what the click below shows.
 */
async function selectArticleText() {
  const paragraph = screen.getByText(/drift engine/);
  const range = document.createRange();
  range.selectNodeContents(paragraph);
  const selection = window.getSelection()!;
  selection.removeAllRanges();
  selection.addRange(range);
  fireEvent.mouseUp(paragraph);
  await act(() => new Promise((resolve) => setTimeout(resolve, 200)));
}

beforeEach(() => {
  // jsdom lays nothing out; the toolbar only needs a rectangle to sit by.
  Range.prototype.getBoundingClientRect = () => new DOMRect(0, 100, 10, 10);
});

afterEach(() => {
  vi.unstubAllGlobals();
  run.mockReset();
});

it("offers a retry when related Page retrieval fails", async () => {
  vi.stubGlobal("fetch", vi.fn()
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(Response.json({ related: [] })));
  render(<Article />);
  await selectArticleText();
  fireEvent.click(screen.getByRole("button", { name: /Find related/ }));
  const retry = await screen.findByRole("button", { name: "Retry" });
  expect(screen.queryByText(/No related pages/)).toBeNull();
  fireEvent.click(retry);
  expect(await screen.findByText(/No related pages/)).toBeVisible();
  expect(run).not.toHaveBeenCalled();
});

describe("SelectionToolbar Expand", () => {
  it("names a failed Agent detection request instead of reporting no Agent installed", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(null, { status: 503 })),
    );
    render(<Article />);
    await selectArticleText();

    fireEvent.click(screen.getByRole("button", { name: /Expand/ }));

    expect(await screen.findByText("Agent detection failed (503)")).toBeVisible();
    expect(screen.queryByText(/No Agent available|on PATH/)).not.toBeInTheDocument();
    expect(run).not.toHaveBeenCalled();
  });

  it("says no Agent is available when detection answers with none", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json({
          agents: [
            {
              id: "codex",
              name: "Codex",
              transport: "cli",
              binary: "codex",
              available: false,
              path: null,
              version: null,
            },
          ],
        }),
      ),
    );
    render(<Article />);
    await selectArticleText();

    fireEvent.click(screen.getByRole("button", { name: /Expand/ }));

    expect(await screen.findByText(/^No Agent available: install claude or codex on PATH/)).toBeVisible();
    expect(run).not.toHaveBeenCalled();
  });
});
