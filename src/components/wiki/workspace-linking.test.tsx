import { afterEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { LinkingSnapshot } from "@/lib/wiki/relationship-discovery/linking-run";
import type { WorkspaceMapState } from "@/lib/wiki/workspace/workspace-map-store";
import { WorkspaceLinking } from "./workspace-linking";

const refresh = vi.hoisted(() => vi.fn());
vi.mock("next/navigation", () => ({ usePathname: () => "/w/ws/map", useRouter: () => ({ refresh }) }));
vi.mock("@/components/wiki/use-agents", async () => {
  const { stubAgentChoice, detectedAgent } = await import("@/test/agent-choice");
  return {
    useAgents: () =>
      stubAgentChoice({
        agents: [detectedAgent({ id: "claude", name: "Claude Code", transport: "cli" })],
        selection: { agentId: "claude" },
      }),
  };
});

const NOW = "2026-12-23T00:00:00.000Z";
const STATE: WorkspaceMapState = { status: "ok", externals: [], connections: [], handOvers: [], revision: `sha256:${"a".repeat(32)}` };

function snapshot(over: Partial<LinkingSnapshot> = {}): LinkingSnapshot {
  return {
    id: "workspace-linking-1",
    phase: "running",
    agent: { id: "claude", model: null, effort: null },
    startedAt: NOW, updatedAt: NOW, lastActivityAt: NOW, heartbeatAt: NOW,
    workspaceId: "ws",
    step: "inventory",
    members: [
      { name: "shop", status: "reading", interfaces: 0, reason: null },
      { name: "docs", status: "skipped", interfaces: 0, reason: "It has no Feature map yet." },
    ],
    usage: { calls: 0, promptTokens: 0, outputTokens: 0 },
    result: null,
    ...over,
  };
}

type Call = { url: string; method: string; body: unknown };

function stub(answer: (call: Call) => Response) {
  const calls: Call[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const call = { url: String(input), method: init?.method ?? "GET", body: init?.body ? JSON.parse(String(init.body)) : undefined };
      calls.push(call);
      return answer(call);
    }),
  );
  return calls;
}

afterEach(() => {
  vi.unstubAllGlobals();
  refresh.mockReset();
});

describe("WorkspaceLinking", () => {
  it("starts with the chosen Agent and names each member's progress", async () => {
    const running = snapshot();
    let started = false;
    const calls = stub(({ method }) => {
      if (method === "POST") {
        started = true;
        return Response.json(running, { status: 202 });
      }
      return Response.json({ run: started ? running : null });
    });
    render(<WorkspaceLinking workspaceId="ws" state={STATE} />);

    await userEvent.setup().click(screen.getByRole("button", { name: "Connect the projects" }));
    expect(await screen.findByText("Reading each project's interfaces")).toBeInTheDocument();
    expect(screen.getByText("(It has no Feature map yet.)")).toBeInTheDocument();
    const post = calls.find((call) => call.method === "POST")!;
    expect(post.url).toBe("/api/workspaces/linking?id=ws");
    expect(post.body).toEqual({ agentId: "claude" });
  });

  it("says what waits for review and what did not pass the checks", async () => {
    const done = snapshot({
      phase: "complete",
      step: "finished",
      members: [{ name: "shop", status: "done", interfaces: 3, reason: null }],
      usage: { calls: 3, promptTokens: 0, outputTokens: 0 },
      result: { externals: 1, connections: 2, proposed: 3, skipped: [{ label: "Pay publishes-to kafka:x", reason: "src/gone.ts is not in the checkout." }] },
    });
    stub(() => Response.json({ run: done }));
    render(<WorkspaceLinking workspaceId="ws" state={STATE} />);

    expect(await screen.findByText("2 Connections and 1 External wait for your review above.")).toBeInTheDocument();
    expect(screen.getByText("1 proposed link did not pass the checks")).toBeInTheDocument();
    expect(screen.getByText("shop").nextSibling).toHaveTextContent("read, 3 interfaces");
  });

  it("offers nothing to start while the Workspace map cannot be read", () => {
    stub(() => Response.json({ run: null }));
    render(<WorkspaceLinking workspaceId="ws" state={{ status: "error", message: "The map cannot be read." } as never} />);
    expect(screen.queryByRole("button", { name: "Connect the projects" })).not.toBeInTheDocument();
    expect(screen.getByText("The map cannot be read.")).toBeInTheDocument();
  });
});
