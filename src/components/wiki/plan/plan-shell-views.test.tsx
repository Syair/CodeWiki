import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { IdleView } from "./plan-shell-views";

describe("IdleView queue metrics", () => {
  it("shows the current-evidence exhausted slice count", () => {
    render(
      <IdleView
        agents={[]}
        agent={null}
        setSelectedAgentId={vi.fn()}
        model=""
        setModel={vi.fn()}
        effort=""
        setEffort={vi.fn()}
        existingPagesCount={1}
        queueSummary={{
          readyProposals: 0,
          staleProposals: 0,
          staleSlices: 0,
          updatingSlices: 0,
          areasRepresented: 0,
          targetGapsRepresented: 2,
          remainingLiveGaps: 2,
          exhaustedSlices: 1,
        }}
        pageBudget={8}
        setPageBudget={vi.fn()}
        onStart={vi.fn(async () => {})}
        onDiscovery={vi.fn(async () => {})}
      />,
    );

    expect(screen.getByText("exhausted")).toBeInTheDocument();
    expect(screen.getByText("1")).toBeInTheDocument();
  });
});
