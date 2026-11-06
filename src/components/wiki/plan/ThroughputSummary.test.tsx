/**
 * The Summary's throughput surface. The recent-runs list is the only reader of
 * the durable Planning run history (`planning-run-history.json`), so these
 * cover the shapes that history can hand it — including records written before
 * a run recorded its Agent.
 */
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import type { PlanningRunSummary } from "@/lib/wiki/planning/planning-throughput";
import { ThroughputSummary } from "./ThroughputSummary";

function run(overrides: Partial<PlanningRunSummary> = {}): PlanningRunSummary {
  return {
    runId: "plan-1",
    startedAt: "2026-08-01T10:00:00.000Z",
    finishedAt: "2026-08-01T10:05:00.000Z",
    status: "completed",
    phaseDurationsMs: { batching: 60_000 },
    elapsedMs: 300_000,
    planningCalls: 2,
    generationCalls: 3,
    estimatedPlanningTokens: 100,
    estimatedGenerationTokens: 200,
    scoutCacheHits: 0,
    scoutCacheMisses: 0,
    validationRetries: 0,
    approvedPages: 4,
    successfulPages: 4,
    failedPages: 0,
    pagesPerHour: 0,
    groupedGenerationCalls: 0,
    groupedPages: 0,
    avoidedGenerationCalls: 0,
    speculativeAgentCalls: 0,
    speculativeCacheHits: 0,
    speculativeDiscarded: 0,
    hiddenPlanningMs: 0,
    ...overrides,
  };
}

describe("the recent-runs list", () => {
  it("shows how each previous run ended, what landed, how long, and what drove it", async () => {
    render(
      <ThroughputSummary
        summary={run()}
        history={[
          run({
            runId: "plan-0",
            status: "cancelled",
            approvedPages: 6,
            successfulPages: 2,
            elapsedMs: 90_000,
            agent: { id: "claude", model: "opus", effort: null },
          }),
        ]}
      />,
    );

    await userEvent.click(screen.getByText("Recent runs"));
    const [entry] = within(screen.getByLabelText("Recent runs")).getAllByRole(
      "listitem",
    );
    expect(entry).toHaveTextContent("cancelled");
    expect(entry).toHaveTextContent("2/6 Pages");
    expect(entry).toHaveTextContent("1m 30s");
    expect(entry).toHaveTextContent("claude · opus");
  });

  it("reads a record written before runs carried an Agent", async () => {
    render(<ThroughputSummary summary={run()} history={[run({ runId: "plan-0" })]} />);

    await userEvent.click(screen.getByText("Recent runs"));
    const [entry] = within(screen.getByLabelText("Recent runs")).getAllByRole(
      "listitem",
    );
    expect(entry).toHaveTextContent("—");
  });

  it("renders nothing extra when the project has no earlier runs", () => {
    render(<ThroughputSummary summary={run()} />);

    expect(screen.queryByText("Recent runs")).toBeNull();
    // The headline summary is still there — an empty history is not an error.
    expect(screen.getByLabelText("Run throughput")).toBeInTheDocument();
  });
});
