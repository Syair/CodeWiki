import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { IdleView, ResidueReportPanel } from "./plan-shell-views";

afterEach(() => {
  vi.unstubAllGlobals();
});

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

describe("ResidueReportPanel", () => {
  it("opens accessibly and shows a live loading state", () => {
    const fetchMock = vi.fn(() => new Promise<Response>(() => {}));
    vi.stubGlobal("fetch", fetchMock);
    render(<ResidueReportPanel />);

    const trigger = screen.getByRole("button", { name: "Why isn't Coverage 100%?" });
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    expect(trigger).toHaveAttribute("aria-controls", "coverage-residue-panel");
    expect(trigger).not.toHaveAttribute("aria-haspopup");
    fireEvent.click(trigger);

    expect(trigger).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("region", { name: "Why isn't Coverage 100%?" })).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("Loading live residue");
    expect(fetchMock).toHaveBeenCalledWith("/api/outline/residue", { cache: "no-store" });
  });

  it("renders live residue data and every gap row", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({
          coverage: { files: 2, documented: 0, mapped: 2, unmapped: 0, nonDocumented: 2 },
          counts: { "hidden-by-decision": 1, exhausted: 1, "awaiting-planning": 0 },
          items: [
            { path: "src/a.ts", reason: "hidden-by-decision" },
            { path: "src/b.ts", reason: "exhausted" },
          ],
        }), { status: 200 }),
      ),
    );
    render(<ResidueReportPanel />);
    fireEvent.click(screen.getByRole("button", { name: "Why isn't Coverage 100%?" }));

    expect(await screen.findByText("src/a.ts")).toBeInTheDocument();
    expect(screen.getByText("src/b.ts")).toBeInTheDocument();
    expect(screen.getByText("Hidden by Planning decision")).toBeInTheDocument();
    expect(screen.getByText("Exhausted at current evidence")).toBeInTheDocument();
  });

  it("closes, returns focus, and fetches fresh data when reopened", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({
          coverage: { files: 1, documented: 0, mapped: 1, unmapped: 0, nonDocumented: 1 },
          counts: { "hidden-by-decision": 0, exhausted: 0, "awaiting-planning": 1 },
          items: [{ path: "src/first.ts", reason: "awaiting-planning" }],
        }), { status: 200 }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({
          coverage: { files: 1, documented: 0, mapped: 1, unmapped: 0, nonDocumented: 1 },
          counts: { "hidden-by-decision": 0, exhausted: 0, "awaiting-planning": 1 },
          items: [{ path: "src/second.ts", reason: "awaiting-planning" }],
        }), { status: 200 }),
      );
    vi.stubGlobal("fetch", fetchMock);
    render(<ResidueReportPanel />);

    const trigger = screen.getByRole("button", { name: "Why isn't Coverage 100%?" });
    fireEvent.click(trigger);
    expect(await screen.findByText("src/first.ts")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Close Coverage residue report" }));
    expect(trigger).toHaveFocus();
    expect(screen.queryByText("src/first.ts")).not.toBeInTheDocument();

    fireEvent.click(trigger);
    expect(await screen.findByText("src/second.ts")).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("shows the server error when the live report cannot load", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ error: "No current project" }), { status: 409 }),
      ),
    );
    render(<ResidueReportPanel />);
    fireEvent.click(screen.getByRole("button", { name: "Why isn't Coverage 100%?" }));

    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("No current project"));
  });
});