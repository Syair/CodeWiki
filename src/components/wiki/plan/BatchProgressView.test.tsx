import { render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { emptyUsage } from "@/lib/wiki/token-usage";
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
