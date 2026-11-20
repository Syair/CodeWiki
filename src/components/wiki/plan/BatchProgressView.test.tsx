import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { emptyUsage } from "@/lib/agents/token-usage";
import { BatchProgressView } from "./BatchProgressView";
import type { OutlineStateSnapshot } from "@/lib/wiki/planning/outline-state";

vi.mock("next/navigation", () => ({
  usePathname: () => "/wiki",
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }),
}));

function categorizingState(): OutlineStateSnapshot {
  return {
    phase: "categorizing",
    categoryStdout: "Reading roots…\nGrouping authentication Pages…",
    batch: [
      {
        id: "page-1",
        title: "Authentication",
        type: "module",
        topic: "Authentication",
        status: "done",
        stdout: "",
        attempts: 1,
        slug: "authentication",
      },
    ],
    tokenUsage: emptyUsage(),
  } as unknown as OutlineStateSnapshot;
}

describe("BatchProgressView Category finalization", () => {
  it("shows the real post-writing stage and latest Agent activity", () => {
    render(
      <BatchProgressView
        state={categorizingState()}
        canRun={false}
        onCancel={async () => {}}
        onRetry={async () => {}}
      />,
    );

    expect(screen.getByText("Organizing wiki")).toBeVisible();
    expect(screen.getByRole("button", { name: "Cancel organizing" })).toBeVisible();

    const status = screen.getByRole("status");
    expect(within(status).getByText("Organizing Categories…")).toBeVisible();
    expect(within(status).getByText("Grouping authentication Pages…")).toBeVisible();
    expect(within(status).getByText("Pages written")).toBeVisible();
    expect(within(status).getByText("Categories")).toHaveAttribute(
      "aria-current",
      "step",
    );
    expect(within(status).getByText("Summary")).toBeVisible();
  });
});

/** A finished run whose Pages landed but whose Category pass did not. */
function unshelvedSummaryState(): OutlineStateSnapshot {
  return {
    ...categorizingState(),
    phase: "summary",
    categoryError: "Categorizing agent exited with code 1: API Error: 529 Overloaded",
  } as unknown as OutlineStateSnapshot;
}


describe("BatchProgressView un-shelved notice", () => {
  it("reports the Pages as written, names the reason, and offers the pass again", async () => {
    const onRetryCategorize = vi.fn(async () => {});
    render(
      <BatchProgressView
        state={unshelvedSummaryState()}
        canRun
        onCancel={async () => {}}
        onRetry={async () => {}}
        onRetryCategorize={onRetryCategorize}
      />,
    );

    // Never an error: the batch finished and its Page is on disk.
    expect(screen.getByText("Generation complete")).toBeVisible();
    expect(
      screen.getByText("Pages are written, but not filed into Categories"),
    ).toBeVisible();
    // The provider's own words, not just "exited with code 1".
    expect(screen.getByText(/API Error: 529 Overloaded/)).toBeVisible();

    await userEvent.click(screen.getByRole("button", { name: "Organize Categories" }));
    expect(onRetryCategorize).toHaveBeenCalledTimes(1);
  });

  it("says nothing when the pass succeeded", () => {
    const { categoryError: _unused, ...clean } = unshelvedSummaryState();
    void _unused;
    render(
      <BatchProgressView
        state={clean as OutlineStateSnapshot}
        canRun
        onCancel={async () => {}}
        onRetry={async () => {}}
        onRetryCategorize={async () => {}}
      />,
    );

    expect(
      screen.queryByText("Pages are written, but not filed into Categories"),
    ).toBeNull();
  });

  it("still explains itself with no Agent to retry with", () => {
    render(
      <BatchProgressView
        state={unshelvedSummaryState()}
        canRun={false}
        onCancel={async () => {}}
        onRetry={async () => {}}
      />,
    );

    expect(
      screen.getByText("Pages are written, but not filed into Categories"),
    ).toBeVisible();
    expect(screen.queryByRole("button", { name: "Organize Categories" })).toBeNull();
  });
});

/** A finished run with one published Page, bound to its Feature as `binding` says. */
function boundSummaryState(binding: unknown): OutlineStateSnapshot {
  return {
    phase: "summary",
    categoryStdout: "",
    batch: [
      {
        id: "page-1",
        title: "Authentication",
        type: "module",
        topic: "Authentication",
        status: "done",
        stdout: "",
        attempts: 1,
        slug: "authentication",
        binding,
      },
    ],
    tokenUsage: emptyUsage(),
  } as unknown as OutlineStateSnapshot;
}

describe("BatchProgressView Feature binding", () => {
  const view = (binding: unknown) =>
    render(
      <BatchProgressView
        state={boundSummaryState(binding)}
        canRun
        onCancel={async () => {}}
        onRetry={async () => {}}
      />,
    );

  it("says a published Page is linked to its Feature", () => {
    view({ state: "bound" });

    expect(screen.getByText("Linked to its Feature in the Feature map.")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Retry binding" })).toBeNull();
  });

  it("says nothing about binding on a Page written for no Feature", () => {
    view(undefined);

    expect(screen.queryByText(/Feature/)).toBeNull();
  });

  it("retries a refused binding by itself, without generating the Page again", async () => {
    const fetchMock = vi.fn(async () => Response.json({ state: "bound" }));
    vi.stubGlobal("fetch", fetchMock);
    const onRetry = vi.fn(async () => {});
    try {
      render(
        <BatchProgressView
          state={boundSummaryState({
            state: "failed",
            message: "The Feature map changed since this run started.",
            retry: ["binding-1"],
          })}
          canRun
          onCancel={async () => {}}
          onRetry={onRetry}
        />,
      );
      expect(screen.getByText("Not linked to its Feature yet")).toBeVisible();
      expect(screen.getByText("The Feature map changed since this run started.")).toBeVisible();
      // The Page is published: it is still offered, and it is not the thing retried.
      expect(screen.getByRole("button", { name: "Open page" })).toBeVisible();

      await userEvent.click(screen.getByRole("button", { name: "Retry binding" }));

      expect(await screen.findByText("Linked to its Feature in the Feature map.")).toBeVisible();
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
      expect(url).toContain("/api/feature-map/bind");
      expect(JSON.parse(init.body as string)).toEqual({ id: "binding-1" });
      expect(onRetry).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
