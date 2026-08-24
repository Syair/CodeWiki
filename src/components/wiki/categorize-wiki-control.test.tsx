import { afterEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { CategorizeWikiControl } from "./categorize-wiki-control";

const router = vi.hoisted(() => ({ refresh: vi.fn() }));

vi.mock("next/navigation", () => ({ useRouter: () => router }));
vi.mock("./agent-model-control", () => ({
  AgentModelBadge: ({ prefix }: { prefix: string }) => <span>{prefix} model</span>,
}));
vi.mock("./use-agents", () => ({
  useAgents: () => ({
    agents: [
      {
        id: "codex",
        name: "Codex",
        transport: "cli",
        binary: "codex",
        available: true,
      },
    ],
    agentId: "codex",
    model: "gpt-5.6-sol",
    effort: "medium",
    loadError: null,
  }),
}));

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  router.refresh.mockReset();
});

describe("CategorizeWikiControl", () => {
  it("posts the configured maintenance selection and reports the applied result", async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>(
      async () =>
        Response.json({
          ok: true,
          result: {
            ok: true,
            status: "applied",
            created: [{ id: "cat-1", slug: "coverage", title: "Coverage" }],
            reused: ["cat-0"],
            dissolved: [],
          },
        }),
    );
    vi.stubGlobal("fetch", fetchMock);

    render(<CategorizeWikiControl />);
    await user.click(screen.getByRole("button", { name: "Categorize wiki" }));

    await waitFor(() => expect(screen.getByText(/Categories updated/)).toBeInTheDocument());
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/categorize",
      expect.objectContaining({ method: "POST" }),
    );
    const request = fetchMock.mock.calls[0][1]!;
    expect(JSON.parse(String(request.body))).toEqual({
      agentId: "codex",
      model: "gpt-5.6-sol",
      effort: "medium",
    });
    expect(router.refresh).toHaveBeenCalledOnce();
  });

  it("tells a surface holding its own view of the forest to re-read", async () => {
    // `router.refresh()` only re-renders server components. The Consolidate
    // proposal is client-fetched, so without this callback it kept showing
    // pre-categorize parents — and ADR-0050 changes which moves those Pages
    // are even allowed once they sit on a shelf.
    const user = userEvent.setup();
    const onApplied = vi.fn();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json({
          ok: true,
          result: {
            ok: true,
            status: "applied",
            created: [],
            reused: ["cat-0"],
            dissolved: [],
          },
        }),
      ),
    );

    render(<CategorizeWikiControl onApplied={onApplied} />);
    await user.click(screen.getByRole("button", { name: "Categorize wiki" }));

    await waitFor(() => expect(onApplied).toHaveBeenCalledOnce());
  });

  it("does not ask for a re-read when the pass changed nothing", async () => {
    const user = userEvent.setup();
    const onApplied = vi.fn();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json({
          ok: true,
          result: { ok: true, status: "skipped-small", pageCount: 4 },
        }),
      ),
    );

    render(<CategorizeWikiControl onApplied={onApplied} />);
    await user.click(screen.getByRole("button", { name: "Categorize wiki" }));

    await waitFor(() => expect(screen.getByText(/No changes needed/)).toBeInTheDocument());
    expect(onApplied).not.toHaveBeenCalled();
  });
});
