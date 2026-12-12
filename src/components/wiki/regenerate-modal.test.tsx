import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RepairAction } from "@/lib/wiki/freshness/freshness-verdict";
import { INITIAL_GEN_PROGRESS } from "@/lib/wiki/generation/gen-events";
import type { GenRunSnapshot } from "@/lib/wiki/generation/gen-run-snapshot";
import {
  withCheckoutRefusal,
  type CheckoutRemedyRefusal,
  type RefusableResult,
} from "@/lib/wiki/placement/checkout-refusal";
import { remedyNotice, type CheckoutRemedyNotice } from "@/lib/wiki/placement/placement-summary";
import { REVALIDATION_FORBIDDEN } from "@/lib/wiki/publication/caller-authority";

const refreshClient = vi.hoisted(() => ({
  runPageRefresh: vi.fn(),
  runPageRevalidation: vi.fn(),
}));
/**
 * The generation run route, at the network boundary: the dialog drives the
 * real generation hook, so a rebuild's refusal reaches it as the run's
 * progress and a confirmation leaves as a new run's request body. Each POST
 * answers with the next snapshot queued, and each read with the next run
 * queued, else no run at all.
 */
const generationRoute = vi.hoisted(() => ({
  answers: [] as unknown[],
  reads: [] as unknown[],
  starts: [] as Record<string, unknown>[],
}));

function stubGenerationRoute() {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (!url.startsWith("/api/generate/run")) throw new Error(`unexpected fetch: ${url}`);
      if (init?.method === "POST") {
        generationRoute.starts.push(JSON.parse(String(init.body)) as Record<string, unknown>);
        const answer = generationRoute.answers.shift();
        if (!answer) throw new Error("no generation run answer queued");
        return Response.json(answer, { status: 202 });
      }
      return Response.json({ run: generationRoute.reads.shift() ?? null });
    }),
  );
}

let runs = 0;

/**
 * A rebuild of this dialog's Page that ended refused, as the run store
 * reports it: each a run of its own, as every start is.
 */
function refusedRebuild(refusal: CheckoutRemedyRefusal): GenRunSnapshot {
  const at = "2026-09-22T00:00:00.000Z";
  runs += 1;
  return {
    id: `run-${runs}`,
    projectPath: "/repo",
    phase: "error",
    agent: { id: "codex", model: null, effort: null },
    startedAt: at,
    updatedAt: at,
    lastActivityAt: at,
    heartbeatAt: at,
    error: refusal.message,
    target: { topic: "Auth", type: null, overwriteSlug: "auth", reformat: false, provenance: null },
    progress: { ...INITIAL_GEN_PROGRESS, phase: "error", errorMessage: refusal.message, refusal },
  };
}

const refreshReader = vi.hoisted(() => vi.fn());
vi.mock("next/navigation", () => ({ usePathname: () => "/wiki", useRouter: () => ({ refresh: refreshReader }) }));
vi.mock("@/lib/wiki/refresh/page-refresh-client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/wiki/refresh/page-refresh-client")>()),
  runPageRefresh: refreshClient.runPageRefresh,
  runPageRevalidation: refreshClient.runPageRevalidation,
}));

/**
 * The refresh client's answer to a body its route sends with `status`, read
 * through the real decoder: a refusal answers its result beside `error`, a
 * Checkout refusal under `refusal` too.
 */
function answer(status: number, body: Record<string, unknown>): RefusableResult<unknown> {
  return withCheckoutRefusal(
    status === 200 ? { ok: true, data: body } : { ok: false, error: String(body.error), status, body },
  );
}

const ok = (body: Record<string, unknown>) => answer(200, body);

/** A refresh's or Revalidation's Checkout refusal, as its route answers it. */
function refusedBy(refusal: CheckoutRemedyRefusal): RefusableResult<unknown> {
  return answer(409, {
    status: "needs-checkout-remedy",
    slug: "auth",
    ...refusal,
    error: refusal.message,
    refusal,
  });
}
// The dialog's Agent and generation hooks talk to API routes; these cases only
// read what its Code freshness panel says about the Freshness anchor.
vi.mock("./use-agents", async (importOriginal) => {
  const { stubAgentChoice } = await import("@/test/agent-choice");
  return {
    ...(await importOriginal<typeof import("./use-agents")>()),
    useAgents: () => stubAgentChoice(),
  };
});
vi.mock("./agent-model-control", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./agent-model-control")>()),
  AgentModelField: () => <p>Agent picker</p>,
}));

import { RegenerateModal } from "./regenerate-modal";
import { stubVerdict } from "@/test/stub-verdict";

beforeEach(() => {
  generationRoute.answers.length = 0;
  generationRoute.reads.length = 0;
  generationRoute.starts.length = 0;
  stubGenerationRoute();
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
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
  humanOnly?: RepairAction[];
  configurationError?: string | null;
}) {
  const {
    recommended = null,
    alternates = EVERY_ACTION,
    remedy = null,
    humanOnly = [],
    configurationError = null,
    ...pageProps
  } = props;
  const verdict = stubVerdict({
    recommended,
    alternates,
    humanOnly,
    remedy: remedy?.kind ?? null,
    wrongRepository: configurationError !== null,
  });
  const element = () => (
    <RegenerateModal
      open
      onClose={() => {}}
      slug="auth"
      title="Auth"
      wikiLocationBase=".codewiki"
      verdict={verdict}
      trunk="main"
      identityError={configurationError}
      {...pageProps}
    />
  );
  const view = render(element());
  // Re-render with the same props, for a hook whose state a case changed.
  return { rerender: () => view.rerender(element()) };
}

/** The names of every button the dialog leaves enabled. */
function enabledButtons(): string[] {
  return screen
    .getAllByRole("button")
    .filter((button) => !(button as HTMLButtonElement).disabled)
    .map((button) => button.getAttribute("aria-label") ?? button.textContent ?? "");
}

/** The Code freshness panel's value for one term. */
function panelValue(term: string): HTMLElement {
  const dd = screen.getByText(term, { selector: "dt" }).nextElementSibling;
  if (!(dd instanceof HTMLElement)) throw new Error(`no value for ${term}`);
  return dd;
}

/**
 * The dialog compares HEAD with the Freshness anchor (2026-09-22).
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
    // HEAD arrives at the basis label's length; the anchor is stored short.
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
 * Reference to send it (amended 2026-09-23): that Agent would be
 * paid to read no evidence.
 */
describe("RegenerateModal actions", () => {
  const changed = { anchorSha: "aaaa111", revalidated: false, headSha: "cccc333" };

  it("makes the rebuild primary when regeneration is recommended, and hides a Refresh with nothing to read", () => {
    renderModal({
      ...changed,
      recommended: "regenerate",
      alternates: ["revalidate", "investigate"],
    });

    expect(screen.getByRole("heading", { name: "Regenerate “Auth”" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Rebuild full Page" })).toHaveClass("bg-primary");
    expect(screen.queryByRole("button", { name: "Refresh affected content" })).toBeNull();
    // One rebuild button, in the footer, not a second escape hatch beside it.
    expect(screen.queryByRole("button", { name: "Rebuild…" })).toBeNull();
    expect(screen.getByText(/but none of its citations did/)).toBeVisible();
    expect(screen.queryByText(/edit only what the stale evidence justifies/)).toBeNull();
  });

  it("keeps Refresh as a secondary action when a Reference is Stale", () => {
    renderModal({ ...changed, recommended: "regenerate" });

    expect(screen.getByRole("button", { name: "Rebuild full Page" })).toHaveClass("bg-primary");
    const refresh = screen.getByRole("button", { name: "Refresh affected content" });
    expect(refresh).not.toHaveClass("bg-primary");
  });

  it("puts no action first when the verdict recommends none", () => {
    // A Fresh Page: nothing needs doing, so Revalidation is offered but not
    // pressed on the reader as though the verdict had asked for it.
    renderModal({ ...changed, recommended: null, alternates: ["regenerate", "revalidate", "investigate"] });

    expect(screen.getByRole("heading", { name: "Freshness of “Auth”" })).toBeVisible();
    const revalidate = screen.getByRole("button", { name: "Content is still accurate" });
    expect(revalidate).not.toHaveClass("bg-primary");
    expect(screen.queryByRole("button", { name: "Refresh affected content" })).toBeNull();
    expect(screen.getByRole("button", { name: "Rebuild…" })).toBeVisible();
  });

  it("leads with Revalidation when the verdict recommends it, Stale Reference or not", () => {
    renderModal({ ...changed, recommended: "revalidate" });

    expect(screen.getByRole("heading", { name: "Revalidate “Auth”" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Content is still accurate" })).toHaveClass(
      "bg-primary",
    );
    expect(screen.getByRole("button", { name: "Refresh affected content" })).not.toHaveClass(
      "bg-primary",
    );
  });

  it("leads with Refresh for a Stale Page, as before", () => {
    renderModal({ ...changed, recommended: "refresh" });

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
      "describe code the anchor commit does not contain.";
    refreshClient.runPageRefresh.mockResolvedValue(
      answer(409, {
        status: "needs-clean-source",
        slug: "auth",
        paths: ["src/auth.ts"],
        message,
        error: message,
      }),
    );
    renderModal({ ...changed, recommended: "refresh" });

    await userEvent
      .setup()
      .click(screen.getByRole("button", { name: "Refresh affected content" }));

    expect(await screen.findByText(message)).toBeVisible();
    expect(screen.queryByText(/was not found/)).toBeNull();
    // Not a localized repair that went wrong, so no rebuild is pushed.
    expect(screen.queryByRole("button", { name: "Rebuild full Page" })).toBeNull();
  });
});

describe("Refresh the reader after publication", () => {
  const changed = { anchorSha: "aaaa111", revalidated: false, headSha: "cccc333" };

  it("refreshes on a published edit before the modal closes", async () => {
    refreshClient.runPageRefresh.mockResolvedValueOnce(answer(200, {
      status: "updated", slug: "auth", editsApplied: 1, attempts: 1,
    }));
    renderModal({ ...changed, recommended: "refresh" });
    await userEvent.setup().click(screen.getByRole("button", { name: "Refresh affected content" }));
    expect(await screen.findByRole("button", { name: "Done — show Page" })).toBeVisible();
    expect(refreshReader).toHaveBeenCalledTimes(1);
  });

  it("does not refresh or claim success when publication is rolled back", async () => {
    refreshClient.runPageRefresh.mockResolvedValueOnce(answer(409, { error: "Publication rolled back." }));
    renderModal({ ...changed, recommended: "refresh" });
    await userEvent.setup().click(screen.getByRole("button", { name: "Refresh affected content" }));
    expect(await screen.findByText("Publication rolled back.")).toBeVisible();
    expect(screen.queryByText(/Refreshed 1 localized/)).toBeNull();
    expect(refreshReader).not.toHaveBeenCalled();
  });

  it("refreshes after a rebuild reports its published Page", async () => {
    const at = new Date().toISOString();
    generationRoute.answers.push({
      id: "rebuilt", projectPath: "/repo", phase: "complete",
      agent: { id: "codex", model: null, effort: null },
      startedAt: at, updatedAt: at, lastActivityAt: at, heartbeatAt: at,
      target: { topic: "Auth", type: null, overwriteSlug: "auth", reformat: false, provenance: null },
      progress: {
        ...INITIAL_GEN_PROGRESS, phase: "done",
        result: { slug: "auth", url: "/wiki/auth", attempts: 1, autoFiledUnder: null },
      },
    } satisfies GenRunSnapshot);
    renderModal({ ...changed, recommended: "regenerate" });
    await userEvent.setup().click(screen.getByRole("button", { name: "Rebuild full Page" }));
    await waitFor(() => expect(refreshReader).toHaveBeenCalledTimes(1));
  });
});

/**
 * Under a Checkout remedy this checkout cannot judge the Page, and
 * every action here would stamp evidence read from it. The dialog names the
 * remedy, once, and offers nothing that writes.
 */
describe("RegenerateModal under a Checkout remedy", () => {
  const pull = remedyNotice("pull", "main");
  const shallow = remedyNotice("fetch-full-history", "main");

  it("withholds every stamping action under pull, and says HEAD is older than the evidence", () => {
    renderModal({
      anchorSha: "aaaa111",
      revalidated: false,
      headSha: "9999999abcde",
      recommended: null,
      alternates: [],
      remedy: pull,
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

  it("names the missing evidence and the main-checkout fetch once under fetch then confirm, offering nothing when no action is a human's", () => {
    const missing = remedyNotice("fetch-then-confirm", "main");
    renderModal({
      anchorSha: "aaaa111",
      revalidated: false,
      headSha: "aaaa111",
      recommended: null,
      alternates: [],
      remedy: missing,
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
 * Every Revalidation failure reads in the server's one wording
 * (`revalidationOutcome`), whatever its status, and a request that never
 * reached the server in the transport's: never as a missing Page.
 */
describe("RegenerateModal Revalidation failures", () => {
  const cases: Array<[string, RefusableResult<unknown>, string]> = [
    ["a forbidden authority", answer(403, { status: "forbidden", error: REVALIDATION_FORBIDDEN }), REVALIDATION_FORBIDDEN],
    [
      "a held lock",
      answer(409, { status: "busy", error: "Another wiki write is in progress. Try again shortly." }),
      "Another wiki write is in progress. Try again shortly.",
    ],
    ["a status this client does not know", answer(429, { status: "rate-limited", error: "Slow down." }), "Slow down."],
    [
      "a request that never reached the server",
      { ok: false, error: "Failed to fetch", refusal: null },
      "Failed to fetch",
    ],
  ];

  it.each(cases)("shows %s in its own words", async (_, result, message) => {
    refreshClient.runPageRevalidation.mockResolvedValue(result);
    renderModal({ anchorSha: "aaaa111", revalidated: false, headSha: "aaaa111" });

    await userEvent.setup().click(screen.getByRole("button", { name: "Content is still accurate" }));

    expect(await screen.findByText(message)).toBeVisible();
    expect(screen.queryByText(/was not found/)).toBeNull();
    // Not a Checkout refusal, so another action may still be tried.
    expect(screen.getByRole("button", { name: "Try another action" })).toBeEnabled();
  });
});

/**
 * Fetch then confirm: evidence a wiki repository's code clone lacks
 * may never have been on the trunk, so no checkout move clears it, and only a
 * human may confirm it. The dialog is a human's: it offers the verdict's
 * human-only actions live, turns each one's `evidence-missing` refusal into a
 * confirm step, and answers it by re-sending the refusal's values and read
 * time exactly, through the same action.
 */
describe("RegenerateModal under fetch then confirm", () => {
  const missing = remedyNotice("fetch-then-confirm", "main");
  const values = ["F00DFEED0000", "c0ffee1"];
  const confirmLabel = "I ran the fetch above: confirm these were never on main";

  function refusal(readAt: number, message: string): CheckoutRemedyRefusal {
    return { code: "evidence-missing", remedy: "fetch-then-confirm", values, readAt, message };
  }
  const first = refusal(
    1_790_000_000_000,
    "This Page holds evidence the code repository's clone does not have (F00DFEED0000, " +
      "c0ffee1). Run `git fetch origin` in the code repository's main checkout (/repo). " +
      "Nothing was written.",
  );
  const second = refusal(
    1_790_000_004_000,
    "No fetch of origin/main at 0123456789ab is recorded in /repo/.git/FETCH_HEAD since the " +
      "refusal this Missing-evidence confirmation answers was read. Then confirm again. " +
      "Nothing was written.",
  );

  const open = {
    anchorSha: "aaaa111",
    revalidated: false,
    headSha: "aaaa111",
    recommended: null,
    alternates: [],
    remedy: missing,
  };

  function step(): HTMLElement {
    return screen.getByRole("region", { name: "Missing-evidence confirmation" });
  }

  it("offers a human the human-only actions live, and names the main checkout once", () => {
    renderModal({ ...open, humanOnly: ["regenerate", "revalidate"] });

    expect(screen.getByRole("heading", { name: "Freshness of “Auth”" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Content is still accurate" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Rebuild…" })).toBeEnabled();
    // Refresh is not among this verdict's human actions, Stale Reference or not.
    expect(screen.queryByRole("button", { name: "Refresh affected content" })).toBeNull();
    expect(screen.getByText("Agent picker")).toBeVisible();
    expect(screen.getByText(/^As a human, you may still take the actions below/)).toBeVisible();
    expect(document.body.textContent?.split(missing.instruction)).toHaveLength(2);
    expect(document.body.textContent?.split("main checkout")).toHaveLength(2);
    expect(screen.queryByRole("button", { name: confirmLabel })).toBeNull();
  });

  it("confirms a Revalidation with the refusal's values and readAt exactly, and answers a second refusal with its new readAt", async () => {
    refreshClient.runPageRevalidation
      .mockResolvedValueOnce(refusedBy(first))
      .mockResolvedValueOnce(refusedBy(second))
      .mockResolvedValueOnce(
        ok({
          status: "revalidated",
          slug: "auth",
          url: "/wiki/auth",
          verifiedAtSha: "784ade4f0a1b",
          sourceClean: true,
        }),
      );
    renderModal({ ...open, humanOnly: ["regenerate", "revalidate"] });
    const user = userEvent.setup();

    await user.click(screen.getByRole("button", { name: "Content is still accurate" }));
    expect(within(await screen.findByRole("region", { name: "Missing-evidence confirmation" })).getByText(first.message)).toBeVisible();
    for (const value of values) expect(within(step()).getByText(value)).toBeVisible();
    // The first attempt carried no confirmation at all.
    expect(refreshClient.runPageRevalidation.mock.calls[0][2]).toBeUndefined();

    await user.click(screen.getByRole("button", { name: confirmLabel }));
    const [slug, signal, confirmation] = refreshClient.runPageRevalidation.mock.calls[1];
    expect(slug).toBe("auth");
    expect(signal).toBeInstanceOf(AbortSignal);
    expect(confirmation).toStrictEqual({ shas: values, readAt: first.readAt });

    // The second refusal replaces the step, and its read time is the one sent next.
    expect(await within(step()).findByText(second.message)).toBeVisible();
    expect(within(step()).queryByText(first.message)).toBeNull();
    await user.click(screen.getByRole("button", { name: confirmLabel }));
    expect(refreshClient.runPageRevalidation.mock.calls[2][2]).toStrictEqual({
      shas: values,
      readAt: second.readAt,
    });
    expect(await screen.findAllByText(/^Revalidated at 784ade4f0a1b/)).not.toHaveLength(0);
  });

  it("confirms a refresh through the refresh route with the refusal's values and readAt", async () => {
    refreshClient.runPageRefresh
      .mockResolvedValueOnce(refusedBy(first))
      .mockResolvedValueOnce(refusedBy(second));
    renderModal({ ...open, humanOnly: ["refresh", "regenerate", "revalidate"] });
    const user = userEvent.setup();

    await user.click(screen.getByRole("button", { name: "Refresh affected content" }));
    await screen.findByRole("region", { name: "Missing-evidence confirmation" });
    expect(refreshClient.runPageRefresh.mock.calls[0][0]).not.toHaveProperty("confirmation");
    await user.click(screen.getByRole("button", { name: confirmLabel }));

    expect(refreshClient.runPageRefresh.mock.calls[1][0]).toStrictEqual({
      slug: "auth",
      agent: { agentId: "codex", model: "", effort: "" },
      confirmation: { shas: values, readAt: first.readAt },
    });
    expect(await within(step()).findByText(second.message)).toBeVisible();
    await user.click(screen.getByRole("button", { name: confirmLabel }));
    expect(refreshClient.runPageRefresh.mock.calls[2][0]).toMatchObject({
      confirmation: { shas: values, readAt: second.readAt },
    });
    expect(refreshClient.runPageRevalidation).not.toHaveBeenCalled();
  });

  it("carries a confirmed refresh's confirmation into the Revalidation that confirms its review", async () => {
    // The Revalidation stamps against the evidence the refresh was confirmed
    // for; sent without it, it would be refused on the same values with a new
    // read time, asking the human to fetch a second time for one attestation.
    refreshClient.runPageRefresh
      .mockResolvedValueOnce(refusedBy(first))
      .mockResolvedValueOnce(
        ok({
          status: "revalidation-required",
          slug: "auth",
          attempts: 1,
          summary: "The Page still explains the changed code.",
        }),
      );
    refreshClient.runPageRevalidation.mockResolvedValue(
      ok({
        status: "revalidated",
        slug: "auth",
        url: "/wiki/auth",
        verifiedAtSha: "784ade4f0a1b",
        sourceClean: true,
      }),
    );
    renderModal({ ...open, humanOnly: ["refresh", "regenerate", "revalidate"] });
    const user = userEvent.setup();

    await user.click(screen.getByRole("button", { name: "Refresh affected content" }));
    await screen.findByRole("region", { name: "Missing-evidence confirmation" });
    await user.click(screen.getByRole("button", { name: confirmLabel }));
    expect(await screen.findByText("The Page still explains the changed code.")).toBeVisible();

    await user.click(screen.getByRole("button", { name: "Confirm and Revalidate" }));
    expect(refreshClient.runPageRevalidation).toHaveBeenCalledTimes(1);
    const [slug, signal, confirmation] = refreshClient.runPageRevalidation.mock.calls[0];
    expect(slug).toBe("auth");
    expect(signal).toBeInstanceOf(AbortSignal);
    expect(confirmation).toStrictEqual({ shas: values, readAt: first.readAt });
    expect(await screen.findAllByText(/^Revalidated at 784ade4f0a1b/)).not.toHaveLength(0);
  });

  it("sends no confirmation with the Revalidation confirming an unconfirmed refresh's review", async () => {
    refreshClient.runPageRefresh.mockResolvedValueOnce(
      ok({
        status: "revalidation-required",
        slug: "auth",
        attempts: 1,
      }),
    );
    refreshClient.runPageRevalidation.mockResolvedValue(
      ok({
        status: "revalidated",
        slug: "auth",
        url: "/wiki/auth",
        verifiedAtSha: "784ade4f0a1b",
        sourceClean: true,
      }),
    );
    renderModal({ anchorSha: "aaaa111", revalidated: false, headSha: "cccc333", recommended: "refresh" });
    const user = userEvent.setup();

    await user.click(screen.getByRole("button", { name: "Refresh affected content" }));
    await user.click(await screen.findByRole("button", { name: "Confirm and Revalidate" }));

    expect(refreshClient.runPageRevalidation).toHaveBeenCalledTimes(1);
    // Two arguments: no confirmation slot at all, not an undefined one.
    expect(refreshClient.runPageRevalidation.mock.calls[0][2]).toBeUndefined();
  });

  it("words a confirmation for one missing value in the singular", async () => {
    const one: CheckoutRemedyRefusal = { ...first, values: ["F00DFEED0000"] };
    refreshClient.runPageRevalidation.mockResolvedValueOnce(refusedBy(one));
    renderModal({ ...open, humanOnly: ["regenerate", "revalidate"] });

    await userEvent.setup().click(screen.getByRole("button", { name: "Content is still accurate" }));

    expect(
      await screen.findByRole("button", { name: "I ran the fetch above: confirm this was never on main" }),
    ).toBeEnabled();
    expect(
      within(step()).getByText(/only if this commit is still missing: you attest it was never on main/),
    ).toBeVisible();
    expect(screen.queryByRole("button", { name: confirmLabel })).toBeNull();
  });

  it("confirms a rebuild by starting a regeneration that carries the refusal's values and readAt", async () => {
    generationRoute.answers.push(refusedRebuild(first), refusedRebuild(second), refusedRebuild(second));
    renderModal({ ...open, humanOnly: ["regenerate", "revalidate"] });
    const user = userEvent.setup();

    await user.click(screen.getByRole("button", { name: "Rebuild…" }));
    expect(within(await screen.findByRole("region", { name: "Missing-evidence confirmation" })).getByText(first.message)).toBeVisible();
    // The refusal is the step, not a failed run to try again.
    expect(screen.queryByRole("button", { name: "Try rebuild again" })).toBeNull();
    expect(generationRoute.starts[0]).toMatchObject({ agentId: "codex", overwriteSlug: "auth" });
    expect(generationRoute.starts[0]).not.toHaveProperty("confirmation");

    await user.click(screen.getByRole("button", { name: confirmLabel }));
    expect(generationRoute.starts[1]).toMatchObject({
      agentId: "codex",
      overwriteSlug: "auth",
      confirmation: { shas: values, readAt: first.readAt },
    });

    // A second refusal replaces the first, read time and all.
    expect(await within(step()).findByText(second.message)).toBeVisible();
    await user.click(screen.getByRole("button", { name: confirmLabel }));
    expect(generationRoute.starts[2]).toMatchObject({
      overwriteSlug: "auth",
      confirmation: { shas: values, readAt: second.readAt },
    });
  });

  it("asks for the confirmation when a rebuild it reattached to ends refused", async () => {
    // The rebuild was started before the reader last left this Page; the
    // dialog follows it, and answers its refusal as it answers its own.
    const refused = refusedRebuild(first);
    generationRoute.reads.push(
      { ...refused, phase: "running", error: null, progress: { ...INITIAL_GEN_PROGRESS, phase: "agent-running" } },
      refused,
    );
    generationRoute.answers.push(refusedRebuild(second));
    renderModal({ ...open, humanOnly: ["regenerate", "revalidate"] });

    const region = await screen.findByRole(
      "region",
      { name: "Missing-evidence confirmation" },
      { timeout: 3_000 },
    );
    expect(within(region).getByText(first.message)).toBeVisible();

    await userEvent.setup().click(screen.getByRole("button", { name: confirmLabel }));
    expect(generationRoute.starts[0]).toMatchObject({
      overwriteSlug: "auth",
      confirmation: { shas: values, readAt: first.readAt },
    });
  });

  it("offers no confirmation for a checkout-behind refusal, only its instruction", async () => {
    const message =
      "This Page holds evidence newer than 0123456789ab, the commit this write would stamp " +
      "(c0ffee1). Pull main in the code repository before any write on this Page. Nothing was written.";
    refreshClient.runPageRevalidation.mockResolvedValue(
      refusedBy({
        code: "checkout-behind",
        remedy: "pull",
        values: ["c0ffee1"],
        readAt: null,
        message,
      }),
    );
    renderModal({ anchorSha: "aaaa111", revalidated: false, headSha: "aaaa111" });

    await userEvent.setup().click(screen.getByRole("button", { name: "Content is still accurate" }));

    expect(await screen.findByText(message)).toBeVisible();
    expect(screen.queryByRole("region", { name: "Missing-evidence confirmation" })).toBeNull();
    expect(screen.queryByRole("button", { name: confirmLabel })).toBeNull();
    // Every other action would meet the same refusal until the checkout moves.
    expect(enabledButtons()).toEqual(["Close", "Close"]);
  });

  it("offers no confirmation for a shallow-history refusal of a refresh", async () => {
    const message =
      "This clone is shallow, so CodeWiki cannot tell whether evidence this Page holds " +
      "(c0ffee1) is older than 0123456789ab. Fetch full history (git fetch --unshallow) in the " +
      "code repository before any write on this Page. Nothing was written.";
    refreshClient.runPageRefresh.mockResolvedValue(
      refusedBy({
        code: "shallow-history",
        remedy: "fetch-full-history",
        values: ["c0ffee1"],
        readAt: null,
        message,
      }),
    );
    renderModal({ anchorSha: "aaaa111", revalidated: false, headSha: "cccc333", recommended: "refresh" });

    await userEvent.setup().click(screen.getByRole("button", { name: "Refresh affected content" }));

    expect(await screen.findByText(message)).toBeVisible();
    expect(screen.queryByRole("button", { name: confirmLabel })).toBeNull();
    expect(screen.queryByText(/was not found/)).toBeNull();
  });

  it("offers no retry for a rebuild refused for the checkout's sake", async () => {
    const message = "This Page holds evidence newer than 0123456789ab. Pull main. Nothing was written.";
    generationRoute.answers.push(
      refusedRebuild({ code: "checkout-behind", remedy: "pull", values: ["c0ffee1"], readAt: null, message }),
    );
    renderModal({ anchorSha: "aaaa111", revalidated: false, headSha: "aaaa111" });

    await userEvent.setup().click(screen.getByRole("button", { name: "Rebuild…" }));

    expect(await screen.findByText(message)).toBeVisible();
    expect(screen.queryByRole("button", { name: confirmLabel })).toBeNull();
    expect(screen.queryByRole("button", { name: "Try rebuild again" })).toBeNull();
  });
});

/**
 * A clone that failed the wiki's code.root check is not known to
 * be the code this Page documents, and every stamp from it is refused. The
 * dialog says so in the one configuration error and offers nothing, rather
 * than advising a Revalidation its own paragraph could not stand behind.
 */
describe("RegenerateModal in a clone of another repository", () => {
  it("shows the configuration error in place of the freshness paragraph and offers nothing", () => {
    const configurationError =
      "CODEWIKI_TARGET (/elsewhere) is not the code repository this wiki documents. Point " +
      "CODEWIKI_TARGET at a clone of the repository whose trunk begins at 111111111111.";
    renderModal({
      anchorSha: "aaaa111",
      revalidated: false,
      headSha: "cccc333",
      recommended: "regenerate",
      alternates: EVERY_ACTION,
      configurationError,
    });

    expect(screen.getByText(configurationError)).toBeVisible();
    expect(screen.queryByText(/Code changed after this Page/)).toBeNull();
    expect(screen.queryByText("Agent picker")).toBeNull();
    expect(screen.getByRole("heading", { name: "Freshness of “Auth”" })).toBeVisible();
    expect(
      screen.getByText("No freshness action is offered from a clone of another code repository."),
    ).toBeVisible();
    expect(enabledButtons()).toEqual(["Close", "Close"]);
  });
});
