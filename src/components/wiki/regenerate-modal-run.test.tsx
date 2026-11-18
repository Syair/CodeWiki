import { act, cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { remedyNotice, type CheckoutRemedyNotice } from "@/lib/wiki/placement/placement-summary";
import { stubVerdict } from "@/test/stub-verdict";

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

vi.mock("@/lib/wiki/generation/gen-run-client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/wiki/generation/gen-run-client")>()),
  genRunClient: {
    read: async () => {
      runs.reads += 1;
      return { ok: true, data: { run: null } };
    },
    start: async () => ({ ok: false, error: "no agent" }),
    cancel: async () => {
      runs.cancels += 1;
      return { ok: true, data: { run: null } };
    },
  },
}));
vi.mock("next/navigation", () => ({ usePathname: () => "/wiki", useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock("./use-agents", async (importOriginal) => {
  const { stubAgentChoice } = await import("@/test/agent-choice");
  return {
    ...(await importOriginal<typeof import("./use-agents")>()),
    useAgents: () => stubAgentChoice(),
  };
});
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
  vi.unstubAllGlobals();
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
      verdict={stubVerdict(
        remedy
          ? { remedy: remedy.kind }
          : { recommended: "refresh", alternates: ["regenerate", "revalidate", "investigate"] },
      )}
      trunk="main"
      identityError={null}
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

/**
 * The Missing-evidence confirmation over the wire, through the real
 * page-refresh client: the dialog's answer to an `evidence-missing` refusal
 * reaches the Revalidation route carrying exactly the refusal's values and
 * read time, so the server checks the fetch against the read the human was
 * shown, not one the client made up.
 */
describe("RegenerateModal confirming missing evidence through the Revalidation route", () => {
  it("posts the refusal's values and readAt, byte for byte, to /api/revalidate/page", async () => {
    const values = ["F00DFEED0000", "c0ffee1"];
    const readAt = 1_790_000_000_000;
    const refusal = {
      code: "evidence-missing",
      remedy: "fetch-then-confirm",
      values,
      readAt,
      message:
        "This Page holds evidence the code repository's clone does not have (F00DFEED0000, " +
        "c0ffee1). Run `git fetch origin` in the code repository's main checkout (/repo). " +
        "Nothing was written.",
    };
    const posts: Array<{ url: string; body: string }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        posts.push({ url, body: String(init?.body) });
        // A refusal answers 409, the result beside `error` and the refusal
        // under `refusal`, as the route's `outcomeResponse` sends it.
        const [status, answer] =
          posts.length === 1
            ? [
                409,
                {
                  status: "needs-checkout-remedy",
                  slug: "auth",
                  ...refusal,
                  error: refusal.message,
                  refusal,
                },
              ]
            : [
                200,
                {
                  status: "revalidated",
                  slug: "auth",
                  url: "/wiki/auth",
                  verifiedAtSha: "784ade4f0a1b",
                  sourceClean: true,
                },
              ];
        return new Response(JSON.stringify(answer), {
          status,
          headers: { "Content-Type": "application/json" },
        });
      }),
    );
    render(
      <RegenerateModal
        open
        onClose={() => {}}
        slug="auth"
        title="Auth"
        anchorSha="aaaa111"
        revalidated={false}
        headSha="aaaa111"
        wikiLocationBase=".codewiki"
        verdict={stubVerdict({
          remedy: "fetch-then-confirm",
          humanOnly: ["regenerate", "revalidate"],
        })}
        trunk="main"
        identityError={null}
      />,
    );
    await flush();
    const user = userEvent.setup();

    await user.click(screen.getByRole("button", { name: "Content is still accurate" }));
    const step = await screen.findByRole("region", { name: "Missing-evidence confirmation" });
    expect(within(step).getByText(refusal.message)).toBeVisible();
    await user.click(
      screen.getByRole("button", {
        name: "I ran the fetch above: confirm these were never on main",
      }),
    );

    expect(await screen.findAllByText(/^Revalidated at 784ade4f0a1b/)).not.toHaveLength(0);
    expect(posts.map((post) => post.url)).toEqual(["/api/revalidate/page", "/api/revalidate/page"]);
    expect(posts[0].body).toBe(JSON.stringify({ slug: "auth" }));
    expect(posts[1].body).toBe(
      JSON.stringify({ slug: "auth", confirmation: { shas: values, readAt } }),
    );
  });
});
