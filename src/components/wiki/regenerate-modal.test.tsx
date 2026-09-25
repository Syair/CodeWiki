import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RepairAction } from "@/lib/wiki/freshness-verdict";
import { remedyNotice, type CheckoutRemedyNotice } from "@/lib/wiki/placement-summary";
import type { RevalidationFailure } from "./refresh-failure";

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
  AgentModelField: () => <p>Agent picker</p>,
}));

import { RegenerateModal } from "./regenerate-modal";

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

/** Every action: what a caller with no verdict permits. */
const EVERY_ACTION: RepairAction[] = ["refresh", "regenerate", "revalidate", "investigate"];

function renderModal(props: {
  anchorSha: string;
  revalidated: boolean;
  headSha: string | null;
  recommended?: RepairAction | null;
  alternates?: RepairAction[];
  remedy?: CheckoutRemedyNotice | null;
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
      alternates={EVERY_ACTION}
      remedy={null}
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

  it("reads a 12-character HEAD and a 7-character anchor of one commit as one commit", () => {
    // HEAD now arrives at the basis label's length; the anchor is stored short.
    renderModal({ anchorSha: "784ade4", revalidated: false, headSha: "784ade4f0a1b" });

    expect(panelValue("Current HEAD")).toHaveTextContent("784ade4f0a1b");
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
 * The dialog puts first the action the Freshness verdict recommends, offers
 * only what the verdict permits, and never offers a Refresh with no Stale
 * Reference to send it (ADR-0041, amended 2026-09-23): that Agent would be
 * paid to read no evidence.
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

  it("puts no action first when the verdict recommends none", () => {
    // A Fresh Page: nothing needs doing, so Revalidation is offered but not
    // pressed on the reader as though the verdict had asked for it.
    renderModal({ ...changed, recommended: null, hasStaleRefs: false });

    expect(screen.getByRole("heading", { name: "Freshness of “Auth”" })).toBeVisible();
    const revalidate = screen.getByRole("button", { name: "Content is still accurate" });
    expect(revalidate).not.toHaveClass("bg-primary");
    expect(screen.queryByRole("button", { name: "Refresh affected content" })).toBeNull();
    expect(screen.getByRole("button", { name: "Rebuild…" })).toBeVisible();
  });

  it("leads with Revalidation when the verdict recommends it, Stale Reference or not", () => {
    renderModal({ ...changed, recommended: "revalidate", hasStaleRefs: true });

    expect(screen.getByRole("heading", { name: "Revalidate “Auth”" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Content is still accurate" })).toHaveClass(
      "bg-primary",
    );
    expect(screen.getByRole("button", { name: "Refresh affected content" })).not.toHaveClass(
      "bg-primary",
    );
  });

  it("leads with Refresh for a Stale Page, as before", () => {
    renderModal({ ...changed, recommended: "refresh", hasStaleRefs: true });

    expect(screen.getByRole("heading", { name: "Refresh “Auth”" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Refresh affected content" })).toHaveClass(
      "bg-primary",
    );
    expect(screen.queryByRole("button", { name: "Rebuild full Page" })).toBeNull();
  });

  it("offers a Broken Page no Refresh, which its verdict withholds", () => {
    // Broken: investigate is the banner's, and Refresh has nothing to anchor on.
    renderModal({
      ...changed,
      recommended: "investigate",
      alternates: ["regenerate", "revalidate"],
      hasStaleRefs: true,
    });

    expect(screen.getByRole("heading", { name: "Freshness of “Auth”" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "Refresh affected content" })).toBeNull();
    expect(screen.getByRole("button", { name: "Content is still accurate" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Rebuild…" })).toBeVisible();
    // The paragraph says why, rather than promising the Refresh it withholds.
    expect(screen.getByText(/a cited symbol no longer resolves/)).toBeVisible();
    expect(screen.queryByText(/Refresh will preserve unaffected prose/)).toBeNull();
    expect(screen.queryByText(/none of its citations did/)).toBeNull();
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

/**
 * Under a Checkout remedy (ADR-0059) this checkout cannot judge the Page, and
 * every action here would stamp evidence read from it. The dialog names the
 * remedy, once, and offers nothing that writes.
 */
describe("RegenerateModal under a Checkout remedy", () => {
  const pull = remedyNotice("pull", "main");
  const shallow = remedyNotice("fetch-full-history", "main");

  /** The names of every button the dialog leaves enabled. */
  function enabledButtons(): string[] {
    return screen
      .getAllByRole("button")
      .filter((button) => !(button as HTMLButtonElement).disabled)
      .map((button) => button.getAttribute("aria-label") ?? button.textContent ?? "");
  }

  it("withholds every stamping action under pull, and says HEAD is older than the evidence", () => {
    renderModal({
      anchorSha: "aaaa111",
      revalidated: false,
      headSha: "9999999abcde",
      recommended: null,
      alternates: [],
      remedy: pull,
      hasStaleRefs: true,
    });

    expect(screen.getByRole("heading", { name: "Freshness of “Auth”" })).toBeVisible();
    expect(enabledButtons()).toEqual(["Close", "Close"]);
    expect(screen.queryByRole("button", { name: "Content is still accurate" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Refresh affected content" })).toBeNull();
    expect(screen.queryByRole("button", { name: /Rebuild/ })).toBeNull();
    // No Agent to pick when nothing can run.
    expect(screen.queryByText("Agent picker")).toBeNull();
    expect(screen.getByText(/^HEAD is older than this Page's evidence/)).toBeVisible();
    expect(screen.queryByText(/Code changed/)).toBeNull();
  });

  it("prints the remedy's instruction exactly once", () => {
    renderModal({
      anchorSha: "aaaa111",
      revalidated: false,
      headSha: "9999999abcde",
      alternates: [],
      remedy: pull,
    });

    expect(pull.instruction).toBe("Pull main in the code repository before any write on this Page.");
    expect(document.body.textContent?.split(pull.instruction)).toHaveLength(2);
  });

  it("lets the remedy win over any recommendation a caller still passes", () => {
    renderModal({
      anchorSha: "aaaa111",
      revalidated: false,
      headSha: "9999999abcde",
      recommended: "regenerate",
      alternates: EVERY_ACTION,
      remedy: pull,
      hasStaleRefs: true,
    });

    expect(screen.getByRole("heading", { name: "Freshness of “Auth”" })).toBeVisible();
    expect(enabledButtons()).toEqual(["Close", "Close"]);
  });

  it("names the shallow history under fetch full history", () => {
    renderModal({
      anchorSha: "aaaa111",
      revalidated: false,
      headSha: "aaaa111",
      alternates: [],
      remedy: shallow,
    });

    expect(
      screen.getByText(/^This shallow clone's history does not reach this Page's evidence/),
    ).toBeVisible();
    expect(document.body.textContent?.split(shallow.instruction)).toHaveLength(2);
    expect(screen.queryByText(/The Page is at HEAD/)).toBeNull();
    expect(enabledButtons()).toEqual(["Close", "Close"]);
  });

  it("names the missing evidence and the main-checkout fetch once under fetch then confirm, offering nothing that writes", () => {
    const missing = remedyNotice("fetch-then-confirm", "main");
    renderModal({
      anchorSha: "aaaa111",
      revalidated: false,
      headSha: "aaaa111",
      recommended: null,
      alternates: [],
      remedy: missing,
      hasStaleRefs: true,
    });

    expect(
      screen.getByText(/^This clone of the code repository lacks some of this Page's evidence/),
    ).toBeVisible();
    // The instruction names the main checkout (the user's decision of
    // 2026-09-25), and the dialog prints it exactly once.
    expect(missing.instruction).toContain("main checkout");
    expect(document.body.textContent?.split(missing.instruction)).toHaveLength(2);
    expect(document.body.textContent?.split("main checkout")).toHaveLength(2);
    expect(enabledButtons()).toEqual(["Close", "Close"]);
    expect(screen.queryByRole("button", { name: "Content is still accurate" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Refresh affected content" })).toBeNull();
    expect(screen.queryByRole("button", { name: /Rebuild/ })).toBeNull();
    expect(screen.queryByText("Agent picker")).toBeNull();
  });
});

/**
 * Every Revalidation failure reads as itself. The chain this replaced ended in
 * "was not found", so any status it did not name told the reader their Page
 * was missing.
 */
describe("RegenerateModal Revalidation failures", () => {
  const cases: Array<[RevalidationFailure, string]> = [
    [{ status: "forbidden" }, "This caller is not authorized to Revalidate."],
    [{ status: "busy" }, "Another wiki write is in progress. Try again shortly."],
    [
      { status: "conflict", target: "source", message: "src/auth.ts changed while reading." },
      "src/auth.ts changed while reading.",
    ],
    [{ status: "invalid", errors: ["bad id", "bad hash"] }, "bad id; bad hash"],
    [{ status: "not-found", slug: "auth" }, 'Page "auth" was not found.'],
    [{ status: "transport-error", message: "Request failed (502)" }, "Request failed (502)"],
  ];

  it.each(cases)("words %j in its own terms", async (result, message) => {
    refreshClient.runPageRevalidation.mockResolvedValue(result);
    renderModal({ anchorSha: "aaaa111", revalidated: false, headSha: "aaaa111" });

    await userEvent.setup().click(screen.getByRole("button", { name: "Content is still accurate" }));

    expect(await screen.findByText(message)).toBeVisible();
  });

  it("never reads a status it does not know as a missing Page", async () => {
    refreshClient.runPageRevalidation.mockResolvedValue({ status: "rate-limited" });
    renderModal({ anchorSha: "aaaa111", revalidated: false, headSha: "aaaa111" });

    await userEvent.setup().click(screen.getByRole("button", { name: "Content is still accurate" }));

    expect(await screen.findByText("Revalidation did not complete (rate-limited).")).toBeVisible();
    expect(screen.queryByText(/was not found/)).toBeNull();
  });
});
