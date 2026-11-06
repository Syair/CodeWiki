import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CheckoutRemedyRefusal } from "@/lib/wiki/placement/checkout-refusal";
import type { MalformedPage } from "@/lib/wiki/store/format-health";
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
vi.mock("./agent-model-control", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./agent-model-control")>()),
  AgentModelBadge: () => null,
}));

import { MalformedSection } from "./malformed-section";

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const malformed: MalformedPage[] = [
  { id: null, slug: "auth", title: "Auth", errors: ["frontmatter: bad indentation"] },
  { id: null, slug: "billing", title: "Billing", errors: ["<Citation>: missing path"] },
];

const values = ["F00DFEED0000", "c0ffee1"];
const refusal: CheckoutRemedyRefusal = {
  code: "evidence-missing",
  remedy: "fetch-then-confirm",
  values,
  readAt: 1_790_000_000_000,
  message:
    "This Page holds evidence the code repository's clone does not have (F00DFEED0000, " +
    "c0ffee1). Run `git --git-dir=/srv/code.git fetch origin`; a fetch run from a linked " +
    "worktree writes its own FETCH_HEAD, which does not count. Nothing was written.",
};
const ok: GenOutcome = { ok: true, slug: "billing", url: "/wiki/billing", attempts: 1, autoFiledUnder: null };

function renderSection() {
  render(
    <MalformedSection
      malformed={malformed}
      agents={[{ id: "codex", available: true } as never]}
      agentId="codex"
      model=""
      effort=""
      disabled={false}
      trunk="main"
    />,
  );
}

function row(title: string): HTMLElement {
  const link = screen.getByRole("link", { name: title });
  const item = link.closest("li");
  if (!item) throw new Error(`no row for ${title}`);
  return item;
}

/**
 * The dashboard's reformat surface answers an `evidence-missing` refusal the
 * way the freshness dialog does (ADR-0059): a malformed Page has no dialog of
 * its own to take the confirmation, so each refused row becomes a confirm
 * step that re-runs that Page's reformat with exactly the refusal's values and
 * read time.
 */
describe("MalformedSection answering an evidence-missing reformat", () => {
  it("leaves Reformat all's refused Page waiting on its own confirmation, and confirms only that Page", async () => {
    generation.runGeneration
      .mockResolvedValueOnce({ ok: false, cancelled: false, message: refusal.message, refusal })
      .mockResolvedValueOnce(ok)
      .mockResolvedValueOnce({ ...ok, slug: "auth", url: "/wiki/auth" });
    renderSection();
    const user = userEvent.setup();

    await user.click(screen.getByRole("button", { name: /Reformat all 2/ }));
    await vi.waitFor(() => expect(router.refresh).toHaveBeenCalledTimes(1));

    const auth = row("Auth");
    const step = within(auth).getByRole("region", { name: "Missing-evidence confirmation" });
    expect(within(step).getByText(refusal.message)).toBeVisible();
    for (const value of values) expect(within(step).getByText(value)).toBeVisible();
    expect(within(auth).queryByRole("button", { name: "Reformat" })).toBeNull();
    expect(within(row("Billing")).queryByRole("region")).toBeNull();

    await user.click(
      within(auth).getByRole("button", { name: "I ran the fetch above: confirm these were never on main" }),
    );
    expect(generation.runGeneration).toHaveBeenCalledTimes(3);
    expect(generation.runGeneration.mock.calls[2][0]).toStrictEqual({
      agent: { agentId: "codex", model: "", effort: "" },
      overwriteSlug: "auth",
      reformat: true,
      confirmation: { shas: values, readAt: refusal.readAt },
    });
    await vi.waitFor(() => expect(router.refresh).toHaveBeenCalledTimes(2));
    expect(screen.queryByRole("region", { name: "Missing-evidence confirmation" })).toBeNull();
  });

  it("shows a refusal that takes no confirmation as its instruction under the row", async () => {
    const message = "This clone is shallow. Fetch full history (git fetch --unshallow). Nothing was written.";
    generation.runGeneration.mockResolvedValueOnce({
      ok: false,
      cancelled: false,
      message,
      refusal: { code: "shallow-history", remedy: "fetch-full-history", values: ["c0ffee1"], readAt: null, message },
    });
    renderSection();

    await userEvent.setup().click(within(row("Auth")).getByRole("button", { name: "Reformat" }));

    expect(await within(row("Auth")).findByText(message)).toBeVisible();
    expect(screen.queryByRole("region", { name: "Missing-evidence confirmation" })).toBeNull();
    expect(screen.queryByRole("button", { name: /I ran the fetch above/ })).toBeNull();
  });
});
