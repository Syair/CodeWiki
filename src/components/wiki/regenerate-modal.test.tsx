import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
// The dialog's Agent and generation hooks talk to API routes; these cases only
// read what its Code freshness panel says about the Freshness anchor.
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
vi.mock("./use-generation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./use-generation")>()),
  useGeneration: () => ({
    progress: { phase: "idle" },
    running: false,
    snapshot: null,
    run: async () => ({ ok: false, cancelled: true, message: "" }),
    cancel: () => {},
    reset: () => {},
  }),
}));
vi.mock("./agent-model-control", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./agent-model-control")>()),
  AgentModelField: () => null,
}));

import { RegenerateModal } from "./regenerate-modal";

afterEach(() => {
  cleanup();
});

function renderModal(props: { anchorSha: string; revalidated: boolean; headSha: string | null }) {
  render(
    <RegenerateModal
      open
      onClose={() => {}}
      slug="auth"
      title="Auth"
      wikiLocationBase=".codewiki"
      {...props}
    />,
  );
}

/** The Code freshness panel's value for one term. */
function panelValue(term: string): HTMLElement {
  const dd = screen.getByText(term, { selector: "dt" }).nextElementSibling;
  if (!(dd instanceof HTMLElement)) throw new Error(`no value for ${term}`);
  return dd;
}

/**
 * The dialog compares HEAD with the Freshness anchor (ADR-0041, 2026-09-22).
 * Compared with `generated_at_sha`, a Page revalidated at HEAD would be told
 * its code changed after generation, and offered a refresh it does not need.
 */
describe("RegenerateModal Code freshness", () => {
  it("reads a Page revalidated at HEAD as at HEAD", () => {
    renderModal({ anchorSha: "bbbb222", revalidated: true, headSha: "bbbb222" });

    expect(panelValue("Page verified at")).toHaveTextContent("bbbb222");
    expect(panelValue("Current HEAD")).not.toHaveClass("text-amber-700");
    expect(screen.getByText(/The Page is at HEAD/)).toBeInTheDocument();
    expect(screen.queryByText(/Code changed/)).toBeNull();
  });

  it("says the code changed after the last verification once HEAD moves on", () => {
    renderModal({ anchorSha: "bbbb222", revalidated: true, headSha: "cccc333" });

    expect(panelValue("Current HEAD")).toHaveClass("text-amber-700");
    expect(
      screen.getByText(/^Code changed after this Page was last verified\./),
    ).toBeInTheDocument();
  });

  it("speaks of generation for a Page that was never revalidated", () => {
    renderModal({ anchorSha: "aaaa111", revalidated: false, headSha: "cccc333" });

    expect(panelValue("Page generated at")).toHaveTextContent("aaaa111");
    expect(screen.getByText(/^Code changed after this Page was generated\./)).toBeInTheDocument();
    expect(screen.queryByText("Page verified at")).toBeNull();
  });
});
