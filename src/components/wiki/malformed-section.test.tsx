import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CheckoutRemedyRefusal } from "@/lib/wiki/placement/checkout-refusal";
import type { MalformedPage } from "@/lib/wiki/store/format-health";
import { INITIAL_GEN_PROGRESS, type GenProgress } from "@/lib/wiki/generation/gen-events";
import type { GenRunSnapshot } from "@/lib/wiki/generation/gen-run-snapshot";

const router = vi.hoisted(() => ({ refresh: vi.fn() }));
/**
 * The reformat is the project's generation run. Its route is stubbed at the
 * network boundary, so the section drives the real reformat and generation
 * hooks: each POST answers with the next run snapshot queued, and its body is
 * the request the run was started with.
 */
const generationRoute = vi.hoisted(() => ({
  answers: [] as unknown[],
  starts: [] as Record<string, unknown>[],
}));

vi.mock("next/navigation", () => ({ useRouter: () => router }));
vi.mock("./agent-model-control", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./agent-model-control")>()),
  AgentModelBadge: () => null,
}));

import { MalformedSection } from "./malformed-section";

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

/** A reformat of `slug` that ended with `progress`, as the run store reports it. */
function reformatRun(slug: string, phase: "complete" | "error", progress: Partial<GenProgress>): GenRunSnapshot {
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
    target: { topic: slug, type: null, overwriteSlug: slug, reformat: true, provenance: null },
    progress: { ...INITIAL_GEN_PROGRESS, ...progress },
  };
}

const refused = (slug: string, answer: CheckoutRemedyRefusal): GenRunSnapshot => ({
  ...reformatRun(slug, "error", { phase: "error", errorMessage: answer.message, refusal: answer }),
  error: answer.message,
});

const reformatted = (slug: string): GenRunSnapshot =>
  reformatRun(slug, "complete", {
    phase: "done",
    result: { slug, url: `/wiki/${slug}`, attempts: 1, autoFiledUnder: null },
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
    generationRoute.answers.push(refused("auth", refusal), reformatted("billing"), reformatted("auth"));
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
    expect(generationRoute.starts).toHaveLength(3);
    expect(generationRoute.starts[2]).toStrictEqual({
      agentId: "codex",
      overwriteSlug: "auth",
      reformat: true,
      confirmation: { shas: values, readAt: refusal.readAt },
    });
    await vi.waitFor(() => expect(router.refresh).toHaveBeenCalledTimes(2));
    expect(screen.queryByRole("region", { name: "Missing-evidence confirmation" })).toBeNull();
  });

  it("shows a refusal that takes no confirmation as its instruction under the row", async () => {
    const message = "This clone is shallow. Fetch full history (git fetch --unshallow). Nothing was written.";
    generationRoute.answers.push(
      refused("auth", { code: "shallow-history", remedy: "fetch-full-history", values: ["c0ffee1"], readAt: null, message }),
    );
    renderSection();

    await userEvent.setup().click(within(row("Auth")).getByRole("button", { name: "Reformat" }));

    expect(await within(row("Auth")).findByText(message)).toBeVisible();
    expect(screen.queryByRole("region", { name: "Missing-evidence confirmation" })).toBeNull();
    expect(screen.queryByRole("button", { name: /I ran the fetch above/ })).toBeNull();
  });
});
