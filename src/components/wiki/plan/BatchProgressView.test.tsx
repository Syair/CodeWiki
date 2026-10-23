import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { emptyUsage } from "@/lib/wiki/runtime/token-usage";
import type { OutlineStateSnapshot } from "./types";
import { BatchProgressView } from "./BatchProgressView";

vi.mock("next/navigation", () => ({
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
        agent={null}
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

const AGENT = { id: "claude", name: "Claude Code", available: true } as never;

describe("BatchProgressView un-shelved notice", () => {
  it("reports the Pages as written, names the reason, and offers the pass again", async () => {
    const onRetryCategorize = vi.fn(async () => {});
    render(
      <BatchProgressView
        state={unshelvedSummaryState()}
        agent={AGENT}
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
        agent={AGENT}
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
        agent={null}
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
