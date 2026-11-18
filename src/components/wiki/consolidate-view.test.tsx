import { afterEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { EnrichedProposal, ConsolidationStatus } from "@/lib/wiki/consolidation/consolidate";
import type { CandidateVerdict } from "@/lib/wiki/consolidation/consolidate-judge";
import { ConsolidateView } from "./consolidate-view";

const router = vi.hoisted(() => ({ refresh: vi.fn(), push: vi.fn() }));

vi.mock("next/navigation", () => ({ usePathname: () => "/wiki", useRouter: () => router }));
vi.mock("./agent-model-control", () => ({
  AgentModelBadge: ({ prefix }: { prefix: string }) => <span>{prefix} model</span>,
}));
vi.mock("./use-agents", async () => {
  const { stubAgentChoice } = await import("@/test/agent-choice");
  return {
    useAgents: () => stubAgentChoice({ selection: { model: "gpt-5.6-sol", effort: "medium" } }),
  };
});
// Stubbed to a bare button so the re-read wiring can be driven directly; the
// real control's own behaviour is covered in categorize-wiki-control.test.tsx.
vi.mock("./categorize-wiki-control", () => ({
  CategorizeWikiControl: ({ onApplied }: { onApplied?: () => void }) => (
    <button onClick={() => onApplied?.()}>stub categorize</button>
  ),
}));

const page = (id: string, title: string) => ({
  id,
  slug: id.toLowerCase(),
  title,
  url: `/wiki/${id.toLowerCase()}`,
  purpose: `${title} purpose.`,
});

const status: ConsolidationStatus = {
  due: true,
  currentCount: 12,
  baseline: 5,
  sinceCount: 7,
  threshold: 5,
};

/** One re-parent: file "Model setup" under "Plan screens". */
const proposal = (newParentId: string, newParentTitle: string): EnrichedProposal => ({
  merges: [],
  reparents: [
    {
      page: page("ID_PAGE", "Model setup"),
      currentParent: null,
      newParent: page(newParentId, newParentTitle),
      currentCategory: null,
      newCategory: null,
      categoryChanged: false,
      currentScore: 0,
      score: 0.8,
      improvement: 0.8,
      confident: true,
    },
  ],
});

const flagFor = (target: string): CandidateVerdict => ({
  kind: "reparent",
  id: "ID_PAGE",
  target,
  verdict: "flag",
  reason: "A planning screen is not a sensible parent for model setup.",
});

/** Serve GET /api/consolidate and POST {op:"judge"} from the given values. */
function stubApi(opts: {
  proposal: EnrichedProposal | (() => EnrichedProposal);
  verdicts?: CandidateVerdict[];
}) {
  const calls: string[] = [];
  const nextProposal = () =>
    typeof opts.proposal === "function" ? opts.proposal() : opts.proposal;
  const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
    const body = init?.body ? (JSON.parse(String(init.body)) as { op?: string }) : null;
    calls.push(body?.op ?? "GET");
    if (body?.op === "judge") {
      return Response.json({ ok: true, verdicts: opts.verdicts ?? [] });
    }
    return Response.json({ status, proposal: nextProposal() });
  });
  vi.stubGlobal("fetch", fetchMock);
  return calls;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  router.refresh.mockReset();
});

describe("ConsolidateView judge join", () => {
  it("attaches a verdict to the row whose move it judged", async () => {
    const user = userEvent.setup();
    stubApi({ proposal: proposal("ID_NEW", "Plan screens"), verdicts: [flagFor("ID_NEW")] });

    render(<ConsolidateView />);
    await screen.findByText("Model setup");
    await user.click(screen.getByRole("button", { name: "Review with Agent" }));

    await waitFor(() =>
      expect(screen.getByText(/Review flagged:/)).toBeInTheDocument(),
    );
  });

  it("leaves a row unjudged when the judge graded a different destination", async () => {
    // The reachable version of this: the wiki changed between the view's fetch
    // and the judge pass, so the server's fresh detection proposed a different
    // parent for the same page. Keyed on the page alone, that verdict attached
    // to — and appeared to have reviewed — the move actually on screen.
    const user = userEvent.setup();
    stubApi({
      proposal: proposal("ID_NEW", "Plan screens"),
      verdicts: [flagFor("ID_SOMETHING_ELSE")],
    });

    render(<ConsolidateView />);
    const row = await screen.findByText("Model setup");
    await user.click(screen.getByRole("button", { name: "Review with Agent" }));

    await waitFor(() =>
      expect(screen.getByText(/flagged 1 candidate/)).toBeInTheDocument(),
    );
    expect(screen.queryByText(/Review flagged:/)).toBeNull();
    // And the row keeps the selection it had: a verdict that judged another
    // move must not silently un-check this one.
    expect(row.closest("li")!.querySelector("input")).toBeChecked();
  });
});

describe("ConsolidateView freshness", () => {
  it("re-reads the proposal after a Category pass moves Pages", async () => {
    const user = userEvent.setup();
    let title = "Plan screens";
    const calls = stubApi({ proposal: () => proposal("ID_NEW", title) });

    render(<ConsolidateView />);
    await screen.findByText("Plan screens");
    expect(calls.filter((c) => c === "GET")).toHaveLength(1);

    // Categorizing re-parents top-level Pages, which is the input this proposal
    // is derived from; `router.refresh()` alone leaves this client view stale.
    title = "Coverage shelf";
    await user.click(screen.getByRole("button", { name: "stub categorize" }));

    await waitFor(() => expect(screen.getByText("Coverage shelf")).toBeInTheDocument());
    expect(calls.filter((c) => c === "GET")).toHaveLength(2);
  });
});


it("cancels an in-flight review without applying late flags", async () => {
  const user = userEvent.setup();
  let reviewSignal: AbortSignal | null | undefined;
  const fetchMock = vi.fn<typeof fetch>(async (_url, init) => {
    if (init?.method === "POST") {
      reviewSignal = init.signal;
      return new Promise((resolve) => {
        init.signal?.addEventListener("abort", () => resolve(Response.json({ ok: true, verdicts: [flagFor("ID_NEW")] })), { once: true });
      });
    }
    return Response.json({ status, proposal: proposal("ID_NEW", "Plan screens") });
  });
  vi.stubGlobal("fetch", fetchMock);
  render(<ConsolidateView />);
  const row = await screen.findByText("Model setup");
  await user.click(screen.getByRole("button", { name: "Review with Agent" }));
  await user.click(screen.getByRole("button", { name: "Cancel review" }));
  expect(reviewSignal?.aborted).toBe(true);
  await waitFor(() => expect(screen.getByRole("button", { name: "Review with Agent" })).toBeEnabled());
  expect(screen.queryByText(/Review flagged:/)).toBeNull();
  expect(row.closest("li")!.querySelector("input")).toBeChecked();
});
