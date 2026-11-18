import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CheckoutRemedyRefusal } from "@/lib/wiki/placement/checkout-refusal";
import { INITIAL_GEN_PROGRESS, type GenProgress } from "@/lib/wiki/generation/gen-events";
import type { GenRunSnapshot } from "@/lib/wiki/generation/gen-run-snapshot";

const router = vi.hoisted(() => ({ refresh: vi.fn() }));
/**
 * The reformat is the project's generation run. Its route is stubbed at the
 * network boundary, so the view drives the real reformat and generation
 * hooks: each POST answers with the next run snapshot queued, and its body is
 * the request the run was started with.
 */
const generationRoute = vi.hoisted(() => ({
  answers: [] as unknown[],
  starts: [] as Record<string, unknown>[],
}));

vi.mock("next/navigation", () => ({ usePathname: () => "/wiki", useRouter: () => router }));
vi.mock("./use-agents", async (importOriginal) => {
  const { stubAgentChoice } = await import("@/test/agent-choice");
  return {
    ...(await importOriginal<typeof import("./use-agents")>()),
    useAgents: () => stubAgentChoice(),
  };
});
vi.mock("./agent-model-control", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./agent-model-control")>()),
  AgentModelBadge: () => null,
}));

import { MalformedPageView } from "./malformed-page";

beforeEach(() => {
  generationRoute.answers.length = 0;
  generationRoute.starts.length = 0;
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
      return Response.json({ run: null });
    }),
  );
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

/** A reformat of this view's Page that ended with `progress`, as the run store reports it. */
function reformatRun(progress: Partial<GenProgress>, phase: "complete" | "error"): GenRunSnapshot {
  const at = "2026-09-22T00:00:00.000Z";
  return {
    id: `run-${generationRoute.starts.length}`,
    projectPath: "/repo",
    phase,
    agent: { id: "codex", model: null, effort: null },
    startedAt: at,
    updatedAt: at,
    lastActivityAt: at,
    heartbeatAt: at,
    target: { topic: "Auth", type: null, overwriteSlug: "auth", reformat: true, provenance: null },
    progress: { ...INITIAL_GEN_PROGRESS, ...progress },
  };
}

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

const refused = (refusal: CheckoutRemedyRefusal): GenRunSnapshot => ({
  ...reformatRun({ phase: "error", errorMessage: refusal.message, refusal }, "error"),
  error: refusal.message,
});

const reformatted = (): GenRunSnapshot =>
  reformatRun(
    {
      phase: "done",
      result: { slug: "auth", url: "/wiki/auth", attempts: 1, autoFiledUnder: null },
    },
    "complete",
  );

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
 * repository. The view is that Page's one surface, so it offers
 * the confirmation itself; without it the refusal would ask for a
 * confirmation nothing could send.
 */
describe("MalformedPageView answering an evidence-missing reformat", () => {
  it("turns the refusal into a confirm step and re-runs the reformat with its values and readAt exactly", async () => {
    generationRoute.answers.push(refused(first), refused(second), reformatted());
    renderView();
    const user = userEvent.setup();

    await user.click(screen.getByRole("button", { name: "Reformat this page" }));
    expect(within(await screen.findByRole("region", { name: "Missing-evidence confirmation" })).getByText(first.message)).toBeVisible();
    expect(within(step()).getByText("F00DFEED0000")).toBeVisible();
    // The refusal is the step, not a failed run to reformat again.
    expect(screen.queryByRole("button", { name: "Reformat this page" })).toBeNull();
    // Shown once, as the step's own words, never again as a failure beside it.
    expect(screen.getAllByText(first.message)).toHaveLength(1);
    const plain = generationRoute.starts[0];
    expect(plain).toStrictEqual({ agentId: "codex", overwriteSlug: "auth", reformat: true });

    // No trunk reached this view, so the label names "the trunk"; the refusal
    // above it names the real one.
    await user.click(
      screen.getByRole("button", { name: "I ran the fetch above: confirm this was never on the trunk" }),
    );
    expect(generationRoute.starts[1]).toStrictEqual({
      ...plain,
      confirmation: { shas: ["F00DFEED0000"], readAt: first.readAt },
    });

    // A second refusal replaces the step, and its read time is the one sent next.
    expect(await within(step()).findByText(second.message)).toBeVisible();
    expect(within(step()).queryByText(first.message)).toBeNull();
    await user.click(
      screen.getByRole("button", { name: "I ran the fetch above: confirm this was never on the trunk" }),
    );
    expect(generationRoute.starts[2]).toMatchObject({
      overwriteSlug: "auth",
      reformat: true,
      confirmation: { shas: ["F00DFEED0000"], readAt: second.readAt },
    });
    await vi.waitFor(() => expect(router.refresh).toHaveBeenCalledTimes(1));
  });

  it("names the trunk it is given", async () => {
    generationRoute.answers.push(refused(first));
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
    generationRoute.answers.push(
      refused({ code: "checkout-behind", remedy: "pull", values: ["c0ffee1"], readAt: null, message }),
    );
    renderView("main");

    await userEvent.setup().click(screen.getByRole("button", { name: "Reformat this page" }));

    expect(await screen.findByText(message)).toBeVisible();
    expect(screen.queryByRole("region", { name: "Missing-evidence confirmation" })).toBeNull();
    expect(screen.queryByRole("button", { name: /I ran the fetch above/ })).toBeNull();
    expect(generationRoute.starts).toHaveLength(1);
  });
});
