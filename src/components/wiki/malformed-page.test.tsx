import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CheckoutRemedyRefusal } from "@/lib/wiki/placement/checkout-refusal";
import type { GenOutcome } from "@/lib/wiki/generation/gen-events";
import type { GenStart } from "@/lib/wiki/generation/gen-run-client";

const router = vi.hoisted(() => ({ refresh: vi.fn() }));
const generation = vi.hoisted(() => ({
  runGeneration: vi.fn<(request: GenStart) => Promise<GenOutcome>>(),
}));

vi.mock("next/navigation", () => ({ useRouter: () => router }));
vi.mock("./use-generation", () => ({
  // The reformat is the project's generation run; these cases drive its outcome.
  useGeneration: () => ({
    progress: { phase: "idle", runAgent: null },
    running: false,
    target: null,
    run: generation.runGeneration,
    cancel: () => {},
    reset: () => {},
  }),
}));
vi.mock("./use-agents", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./use-agents")>()),
  useAgents: () => ({
    agents: [{ id: "codex", available: true }],
    agentId: "codex",
    model: "",
    effort: "",
  }),
}));
vi.mock("./agent-model-control", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./agent-model-control")>()),
  AgentModelBadge: () => null,
}));

import { MalformedPageView } from "./malformed-page";

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

function missing(readAt: number, message: string): CheckoutRemedyRefusal {
  return {
    code: "evidence-missing",
    remedy: "fetch-then-confirm",
    values: ["F00DFEED0000"],
    readAt,
    message,
  };
}

const first = missing(
  1_790_000_000_000,
  "This Page holds evidence the code repository's clone does not have (F00DFEED0000). Run " +
    "`git fetch origin` in the code repository's main checkout (/repo). Nothing was written.",
);
const second = missing(
  1_790_000_004_000,
  "No fetch of origin/main at 0123456789ab is recorded in /repo/.git/FETCH_HEAD since the " +
    "refusal this Missing-evidence confirmation answers was read. Then confirm again. " +
    "Nothing was written.",
);

const refused = (refusal: CheckoutRemedyRefusal): GenOutcome => ({
  ok: false,
  cancelled: false,
  message: refusal.message,
  refusal,
});

function renderView(trunk?: string | null) {
  render(
    <MalformedPageView
      slug="auth"
      errors={["frontmatter: bad indentation"]}
      source={"---\ntitle: Auth\n  type: module\n---\n"}
      {...(trunk === undefined ? {} : { trunk })}
    />,
  );
}

function step(): HTMLElement {
  return screen.getByRole("region", { name: "Missing-evidence confirmation" });
}

/**
 * A malformed Page never renders the freshness dialog, yet its reformat is a
 * regeneration Monotone capture can refuse as `evidence-missing` in a wiki
 * repository (ADR-0059). The view is that Page's one surface, so it offers
 * the confirmation itself; without it the refusal would ask for a
 * confirmation nothing could send.
 */
describe("MalformedPageView answering an evidence-missing reformat", () => {
  it("turns the refusal into a confirm step and re-runs the reformat with its values and readAt exactly", async () => {
    generation.runGeneration
      .mockResolvedValueOnce(refused(first))
      .mockResolvedValueOnce(refused(second))
      .mockResolvedValueOnce({ ok: true, slug: "auth", url: "/wiki/auth", attempts: 1, autoFiledUnder: null });
    renderView();
    const user = userEvent.setup();

    await user.click(screen.getByRole("button", { name: "Reformat this page" }));
    expect(within(await screen.findByRole("region", { name: "Missing-evidence confirmation" })).getByText(first.message)).toBeVisible();
    expect(within(step()).getByText("F00DFEED0000")).toBeVisible();
    // The refusal is the step, not a failed run to reformat again.
    expect(screen.queryByRole("button", { name: "Reformat this page" })).toBeNull();
    // Shown once, as the step's own words, never again as a failure beside it.
    expect(screen.getAllByText(first.message)).toHaveLength(1);
    const [plain] = generation.runGeneration.mock.calls[0];
    expect(plain).toStrictEqual({
      agent: { agentId: "codex", model: "", effort: "" },
      overwriteSlug: "auth",
      reformat: true,
    });

    // No trunk reached this view, so the label names "the trunk"; the refusal
    // above it names the real one.
    await user.click(
      screen.getByRole("button", { name: "I ran the fetch above: confirm this was never on the trunk" }),
    );
    expect(generation.runGeneration.mock.calls[1][0]).toStrictEqual({
      ...plain,
      confirmation: { shas: ["F00DFEED0000"], readAt: first.readAt },
    });

    // A second refusal replaces the step, and its read time is the one sent next.
    expect(await within(step()).findByText(second.message)).toBeVisible();
    expect(within(step()).queryByText(first.message)).toBeNull();
    await user.click(
      screen.getByRole("button", { name: "I ran the fetch above: confirm this was never on the trunk" }),
    );
    expect(generation.runGeneration.mock.calls[2][0]).toMatchObject({
      overwriteSlug: "auth",
      reformat: true,
      confirmation: { shas: ["F00DFEED0000"], readAt: second.readAt },
    });
    await vi.waitFor(() => expect(router.refresh).toHaveBeenCalledTimes(1));
  });

  it("names the trunk it is given", async () => {
    generation.runGeneration.mockResolvedValueOnce(refused(first));
    renderView("main");

    await userEvent.setup().click(screen.getByRole("button", { name: "Reformat this page" }));

    expect(
      await screen.findByRole("button", { name: "I ran the fetch above: confirm this was never on main" }),
    ).toBeEnabled();
  });

  it("offers no confirmation for a checkout-behind refusal, only its instruction", async () => {
    const message =
      "This Page holds evidence newer than 0123456789ab, the commit this write would stamp " +
      "(c0ffee1). Pull main in the code repository before any write on this Page. Nothing was written.";
    generation.runGeneration.mockResolvedValueOnce(
      refused({ code: "checkout-behind", remedy: "pull", values: ["c0ffee1"], readAt: null, message }),
    );
    renderView("main");

    await userEvent.setup().click(screen.getByRole("button", { name: "Reformat this page" }));

    expect(await screen.findByText(message)).toBeVisible();
    expect(screen.queryByRole("region", { name: "Missing-evidence confirmation" })).toBeNull();
    expect(screen.queryByRole("button", { name: /I ran the fetch above/ })).toBeNull();
    expect(generation.runGeneration).toHaveBeenCalledTimes(1);
  });
});
