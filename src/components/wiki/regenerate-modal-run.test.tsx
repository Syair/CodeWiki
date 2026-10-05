import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { remedyNotice, type CheckoutRemedyNotice } from "@/lib/wiki/placement-summary";

/**
 * The freshness dialog against the real generation hook (COD-195).
 *
 * The reader mounts this dialog closed on every Page. It used to cancel the
 * project's generation run whenever it sat closed, so each reader mount sent a
 * DELETE: that aborted any rebuild still running for the project, and with no
 * run the empty answer read as a lost run, so the dialog opened onto "Full
 * Page rebuild failed" instead of its actions. The other dialog tests stub
 * `useGeneration`, which is why none of them could see it.
 */

const runs = vi.hoisted(() => ({ reads: 0, cancels: 0 }));

vi.mock("@/lib/wiki/gen-run-client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/wiki/gen-run-client")>()),
  genRunClient: {
    read: async () => {
      runs.reads += 1;
      return { run: null };
    },
    start: async () => ({ status: "transport-error", message: "no agent" }),
    cancel: async () => {
      runs.cancels += 1;
      return { run: null };
    },
  },
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock("./use-agents", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./use-agents")>()),
  useAgents: () => ({
    agents: [{ id: "codex", available: true }],
    agentId: "codex",
    setAgentId: () => {},
    model: "",
    setModel: () => {},
    effort: "",
    setEffort: () => {},
    loadError: null,
  }),
}));
vi.mock("./agent-model-control", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./agent-model-control")>()),
  AgentModelField: () => null,
}));

import { RegenerateModal } from "./regenerate-modal";

beforeEach(() => {
  runs.reads = 0;
  runs.cancels = 0;
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const flush = async () => {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
};

function dialog(open: boolean, remedy: CheckoutRemedyNotice | null = null) {
  return (
    <RegenerateModal
      open={open}
      onClose={() => {}}
      slug="auth"
      title="Auth"
      anchorSha="aaaa111"
      revalidated={false}
      headSha="bbbb222"
      wikiLocationBase=".codewiki"
      // A remedy's verdict recommends nothing and permits nothing.
      recommended={remedy ? null : "refresh"}
      alternates={remedy ? [] : ["regenerate", "revalidate", "investigate"]}
      remedy={remedy}
      hasStaleRefs
    />
  );
}

describe("RegenerateModal and the project's generation run", () => {
  it("never cancels the project's run while it sits closed", async () => {
    const { rerender } = render(dialog(false));
    await flush();
    rerender(dialog(false));
    await flush();

    expect(runs.cancels).toBe(0);
  });

  it("opens onto its actions, not onto a lost run", async () => {
    const { rerender } = render(dialog(false));
    await flush();
    rerender(dialog(true));
    await flush();

    expect(screen.getByRole("button", { name: /Refresh affected content/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Content is still accurate/ })).toBeInTheDocument();
    expect(screen.queryByText("Full Page rebuild failed.")).toBeNull();
    expect(screen.queryByText(/no longer available/)).toBeNull();
  });

  it("leaves the run alone when the dialog closes", async () => {
    const { rerender } = render(dialog(true));
    await flush();
    rerender(dialog(false));
    await flush();

    expect(runs.cancels).toBe(0);
  });

  it("opens onto the remedy under a Checkout remedy, with nothing to run and nothing cancelled", async () => {
    const pull = remedyNotice("pull", "main");
    const { rerender } = render(dialog(false, pull));
    await flush();
    rerender(dialog(true, pull));
    await flush();

    expect(screen.getByText(new RegExp(pull.instruction))).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Refresh affected content/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /Content is still accurate/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /Rebuild/ })).toBeNull();
    expect(screen.queryByText("Full Page rebuild failed.")).toBeNull();
    expect(runs.cancels).toBe(0);
  });
});
