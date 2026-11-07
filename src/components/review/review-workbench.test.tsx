import { afterEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReviewCandidate } from "@/lib/review/types";
import type { ReviewExplanation, ReviewPayload, ReviewRefs } from "@/lib/review/wire";
import { ReviewWorkbench } from "./review-workbench";

const agentChoice = vi.hoisted(() => ({
  selection: { agentId: "deepseek", model: "flash", effort: "high" },
}));

vi.mock("@/components/wiki/use-agents", () => ({
  useAgents: () => ({ agents: [], selection: { ...agentChoice.selection }, set: {}, canRun: true, unavailableReason: null }),
}));

const BEFORE = "a".repeat(40);
const HEAD = "b".repeat(40);

function candidate(i: number): ReviewCandidate {
  const symbol = `use${i}`;
  return {
    id: `c${i}`,
    unit: { path: `src/user${i}.ts`, symbol, lines: null, key: `src/user${i}.ts#${symbol}` },
    sources: i === 0 ? ["shared-page", "import"] : ["occurrence"],
    triggers: ["src/api.ts#call"],
    evidence: [{ source: "occurrence", name: "call", line: 3, kind: "use", support: "syntax", triggers: ["src/api.ts#call"], fanOut: 4 }],
    order: { sources: 1, fanOut: 4, granularity: "symbol", test: false },
  };
}

const REFS: ReviewRefs = { current: "feature", branches: ["feature", "main"], defaultBase: "main", recent: [{ sha: HEAD, subject: "change" }, { sha: BEFORE, subject: "base" }] };
const PAYLOAD: ReviewPayload = {
  session: "s1",
  snapshot: {
    id: "snap",
    repository: "/repo",
    sourceRel: "",
    comparison: "branch",
    requested: { base: "main", head: "feature" },
    before: BEFORE,
    head: HEAD,
    wiki: { kind: "in-repo", commit: BEFORE, wikiRel: ".codewiki" },
    policy: "review-1",
  },
  changes: [{ path: "src/api.ts", oldPath: null, status: "modified", symbols: { changed: ["call"], added: [], removed: [] }, unanalyzed: [] }],
  candidates: [0, 1, 2, 3, 4].map(candidate),
  sources: [{ source: "shared-page", status: "ran", notes: [] }],
};

const explained = (id: string): ReviewExplanation => ({
  status: "explained",
  candidate: id,
  verdict: id === "c0" ? "concrete-question" : "no-question-yet",
  question: id === "c0" ? "Does use0 still pass the old argument?" : null,
  impact: "call() now takes two arguments.",
  supporting: [{ kind: "code", side: "head", path: "src/user0.ts", lines: [3, 3], note: "one argument", verified: true, problem: null }],
  against: [{ kind: "page", slug: "gone", note: "invented", verified: false, problem: "No such Page at the snapshot wiki" }],
  unknowns: [],
  agent: { id: "deepseek", model: "flash", effort: "high" },
  channel: "api",
  revision: HEAD,
  tools: [{ name: "read_file", args: '{"path":"src/user0.ts"}', outcome: "ok", truncated: false, items: null, ms: 3, read: [{ path: "src/user0.ts", lines: [1, 9] }] }],
  ms: 1200,
  usage: null,
});

function stubApi(options: { explanationError?: string } = {}) {
  const calls: { method: string; url: string; body: Record<string, unknown> | null }[] = [];
  let releaseAsk: (() => void) | null = null;
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : null;
    calls.push({ method, url, body });
    if (url.startsWith("/api/review/refs")) return Response.json(REFS);
    if (url === "/api/review" && method === "POST") return Response.json(PAYLOAD);
    if (url.startsWith("/api/review?") && method === "DELETE") return Response.json({ closed: true });
    if (url.startsWith("/api/review/explain")) {
      return options.explanationError
        ? Response.json({ error: options.explanationError }, { status: 503 })
        : Response.json(explained(String(body?.candidate)));
    }
    if (url.startsWith("/api/review/diff")) return Response.json({ path: "src/api.ts", diff: "@@ -1 +1 @@\n-call(a)\n+call(a, b)", truncated: false });
    if (url.startsWith("/api/review/source")) {
      const side = new URL(url, "http://x").searchParams.get("side");
      return Response.json({ path: "src/user0.ts", ext: ".ts", symbol: "use0", symbolLine: 1, startLine: 1, endLine: 1, totalLines: 1, body: side === "before" ? "old body" : "new body", side, linesHtml: null });
    }
    if (url.startsWith("/api/review/wiki")) return Response.json({ candidate: "c0", pages: [] });
    if (url.startsWith("/api/review/ask")) {
      await new Promise<void>((resolve, reject) => {
        releaseAsk = resolve;
        init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
      });
      return Response.json({ ...explained("c0"), status: "answered", question: body?.question, answer: "It does.", evidence: [], unknowns: [] });
    }
    return Response.json({ error: "unexpected" }, { status: 500 });
  });
  vi.stubGlobal("fetch", fetchMock);
  return { calls, releaseAsk: () => releaseAsk?.() };
}

afterEach(() => {
  agentChoice.selection = { agentId: "deepseek", model: "flash", effort: "high" };
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("ReviewWorkbench", () => {
  it("keeps provider defaults out of requests and shows a failed explanation without a model label", async () => {
    agentChoice.selection = { agentId: "deepseek", model: "", effort: "" };
    const api = stubApi({ explanationError: "Agent unavailable" });
    const user = userEvent.setup();
    render(<ReviewWorkbench />);
    await waitFor(() => expect(screen.getByLabelText("Base")).toHaveValue("main"));
    await user.click(screen.getByRole("button", { name: "Compare" }));

    expect(await screen.findByText("Agent unavailable")).toBeInTheDocument();
    const explanation = screen.getByRole("region", { name: "Explanation" });
    expect(explanation).toHaveTextContent("deepseek · no tools (degraded) · 0.0 s");
    expect(explanation).not.toHaveTextContent("flash");
    expect(api.calls.filter((call) => call.url === "/api/review/explain").map((call) => call.body))
      .toEqual(["c0", "c1", "c2"].map((candidate) => ({ session: "s1", candidate, agentId: "deepseek" })));

    await user.click(within(explanation).getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(api.calls.filter((call) => call.url === "/api/review/explain")).toHaveLength(4));
    expect(api.calls.filter((call) => call.url === "/api/review/explain").at(-1)?.body)
      .toEqual({ session: "s1", candidate: "c0", agentId: "deepseek" });
  });

  it("opens a branch comparison, explains the first three candidates, and shows checked evidence", async () => {
    const api = stubApi();
    const user = userEvent.setup();
    render(<ReviewWorkbench />);

    await waitFor(() => expect(screen.getByLabelText("Base")).toHaveValue("main"));
    expect(screen.getByLabelText("Head")).toHaveValue("feature");
    await user.click(screen.getByRole("button", { name: "Compare" }));

    const list = await screen.findByRole("listbox", { name: "Candidates" });
    expect(within(list).getAllByRole("option")).toHaveLength(5);
    expect(api.calls.find((c) => c.url === "/api/review")?.body).toEqual({ comparison: "branch", base: "main", head: "feature" });
    await waitFor(() => expect(api.calls.filter((c) => c.url === "/api/review/explain").map((c) => c.body?.candidate)).toEqual(["c0", "c1", "c2"]));
    expect(api.calls.find((c) => c.url === "/api/review/explain")?.body).toMatchObject({ agentId: "deepseek", model: "flash", effort: "high" });

    expect(await screen.findByText("Does use0 still pass the old argument?")).toBeInTheDocument();
    expect(screen.getByText(/unverified: No such Page/)).toBeInTheDocument();
    expect(screen.getByText(/listed 4 candidates/)).toBeInTheDocument();
    expect(await screen.findByText("+call(a, b)")).toBeInTheDocument();
    expect(await screen.findByText("new body")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "before" }));
    expect(await screen.findByText("old body")).toBeInTheDocument();
  });

  it("moves through candidates with the keyboard and explains the rest only on request", async () => {
    const api = stubApi();
    const user = userEvent.setup();
    render(<ReviewWorkbench />);
    await waitFor(() => expect(screen.getByLabelText("Base")).toHaveValue("main"));
    await user.click(screen.getByRole("button", { name: "Compare" }));
    const list = await screen.findByRole("listbox", { name: "Candidates" });

    list.focus();
    for (let i = 0; i < 4; i++) await user.keyboard("{ArrowDown}");
    expect(within(list).getAllByRole("option")[4]).toHaveAttribute("aria-selected", "true");
    await user.click(await screen.findByRole("button", { name: /Explain this candidate/ }));
    await waitFor(() => expect(api.calls.filter((c) => c.url === "/api/review/explain").map((c) => c.body?.candidate)).toContain("c4"));

    await user.click(screen.getByRole("tab", { name: /All changes/ }));
    expect(await screen.findByText("modified: 1 changed")).toBeInTheDocument();
  });

  it("cancels a follow-up and closes the session when leaving", async () => {
    const api = stubApi();
    const user = userEvent.setup();
    const { unmount } = render(<ReviewWorkbench />);
    await waitFor(() => expect(screen.getByLabelText("Base")).toHaveValue("main"));
    await user.click(screen.getByRole("button", { name: "Compare" }));
    await screen.findByRole("listbox", { name: "Candidates" });

    await user.type(screen.getByLabelText("Ask about this candidate"), "Is the new argument optional?{Enter}");
    expect(await screen.findByText("Reading…")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Cancel the question" }));
    expect(await screen.findByText("Cancelled.")).toBeInTheDocument();

    unmount();
    expect(api.calls.some((c) => c.method === "DELETE" && c.url === "/api/review?session=s1")).toBe(true);
  });
});
