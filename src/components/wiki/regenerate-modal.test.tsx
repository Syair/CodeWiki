import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RepairAction } from "@/lib/wiki/freshness-verdict";

const refreshClient = vi.hoisted(() => ({
  runPageRefresh: vi.fn(),
  runPageRevalidation: vi.fn(),
}));

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock("@/lib/wiki/page-refresh-client", () => ({
  runPageRefresh: refreshClient.runPageRefresh,
  runPageRevalidation: refreshClient.runPageRevalidation,
}));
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
  vi.clearAllMocks();
});

function renderModal(props: {
  anchorSha: string;
  revalidated: boolean;
  headSha: string | null;
  recommended?: RepairAction | null;
  hasStaleRefs?: boolean;
}) {
  render(
    <RegenerateModal
      open
      onClose={() => {}}
      slug="auth"
      title="Auth"
      wikiLocationBase=".codewiki"
      recommended={null}
      hasStaleRefs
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

/**
 * The dialog puts first the action the Freshness verdict recommends, and never
 * offers a Refresh with no Stale Reference to send it (ADR-0041, amended
 * 2026-09-23): that Agent would be paid to read no evidence.
 */
describe("RegenerateModal actions", () => {
  const changed = { anchorSha: "aaaa111", revalidated: false, headSha: "cccc333" };

  it("makes the rebuild primary when regeneration is recommended, and hides a Refresh with nothing to read", () => {
    renderModal({ ...changed, recommended: "regenerate", hasStaleRefs: false });

    expect(screen.getByRole("heading", { name: "Regenerate “Auth”" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Rebuild full Page" })).toHaveClass("bg-primary");
    expect(screen.queryByRole("button", { name: "Refresh affected content" })).toBeNull();
    // One rebuild button, in the footer, not a second escape hatch beside it.
    expect(screen.queryByRole("button", { name: "Rebuild…" })).toBeNull();
    expect(screen.getByText(/but none of its citations did/)).toBeVisible();
    expect(screen.queryByText(/edit only what the stale evidence justifies/)).toBeNull();
  });

  it("keeps Refresh as a secondary action when a Reference is Stale", () => {
    renderModal({ ...changed, recommended: "regenerate", hasStaleRefs: true });

    expect(screen.getByRole("button", { name: "Rebuild full Page" })).toHaveClass("bg-primary");
    const refresh = screen.getByRole("button", { name: "Refresh affected content" });
    expect(refresh).not.toHaveClass("bg-primary");
  });

  it("leads with Revalidation when nothing is Stale and nothing else is recommended", () => {
    renderModal({ ...changed, recommended: null, hasStaleRefs: false });

    expect(screen.getByRole("heading", { name: "Revalidate “Auth”" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Content is still accurate" })).toHaveClass(
      "bg-primary",
    );
    expect(screen.queryByRole("button", { name: "Refresh affected content" })).toBeNull();
    expect(screen.getByRole("button", { name: "Rebuild…" })).toBeVisible();
  });

  it("leads with Refresh for a Stale Page, as before", () => {
    renderModal({ ...changed, recommended: "refresh", hasStaleRefs: true });

    expect(screen.getByRole("heading", { name: "Refresh “Auth”" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Refresh affected content" })).toHaveClass(
      "bg-primary",
    );
    expect(screen.queryByRole("button", { name: "Rebuild full Page" })).toBeNull();
  });

  it("shows a needs-clean-source refusal in its own words, paths included", async () => {
    const message =
      "src/auth.ts has uncommitted changes under a stale citation, so a refresh would " +
      "describe code the anchor commit does not contain (ADR-0039).";
    refreshClient.runPageRefresh.mockResolvedValue({
      status: "needs-clean-source",
      slug: "auth",
      paths: ["src/auth.ts"],
      message,
    });
    renderModal({ ...changed, recommended: "refresh", hasStaleRefs: true });

    await userEvent
      .setup()
      .click(screen.getByRole("button", { name: "Refresh affected content" }));

    expect(await screen.findByText(message)).toBeVisible();
    expect(screen.queryByText(/was not found/)).toBeNull();
    // Not a localized repair that went wrong, so no rebuild is pushed.
    expect(screen.queryByRole("button", { name: "Rebuild full Page" })).toBeNull();
  });
});
