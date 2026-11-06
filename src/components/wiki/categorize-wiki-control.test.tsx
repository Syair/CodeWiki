import { afterEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { CategorizeRunSnapshot } from "@/lib/wiki/categories/categorize-run-store";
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

const NOW = "2026-08-24T00:00:00.000Z";

function snapshot(
  overrides: Partial<CategorizeRunSnapshot> = {},
): CategorizeRunSnapshot {
  return {
    id: "categorize-1",
    projectPath: "C:/repo",
    phase: "running",
    agent: { id: "codex", model: "gpt-5.6-sol", effort: "medium" },
    stdout: "",
    result: null,
    startedAt: NOW,
    updatedAt: NOW,
    lastActivityAt: NOW,
    heartbeatAt: NOW,
    ...overrides,
  };
}

/**
 * The run endpoint as the control sees it: GET reports whatever the store
 * holds, POST starts a run. `terminal` is what the run settles to once started.
 */
function stubRunEndpoint(options: {
  terminal?: CategorizeRunSnapshot;
  /** Already in flight before this client mounted. */
  existing?: CategorizeRunSnapshot | null;
}) {
  let started = options.existing ?? null;
  const fetchMock = vi.fn<
    (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>
  >(async (_input, init) => {
    const method = init?.method ?? "GET";
    if (method === "POST") {
      started = snapshot();
      // The run settles by the time the first poll lands.
      const settled = options.terminal;
      if (settled) started = settled;
      return Response.json(snapshot(), { status: 202 });
    }
    return Response.json({ run: started });
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  router.refresh.mockReset();
});

const applied = snapshot({
  phase: "complete",
  result: {
    ok: true,
    status: "applied",
    created: [{ id: "cat-1", slug: "coverage", title: "Coverage" }],
    reused: ["cat-0"],
    dissolved: [],
  },
});

describe("CategorizeWikiControl", () => {
  it("posts the configured maintenance selection and reports the applied result", async () => {
    const user = userEvent.setup();
    const fetchMock = stubRunEndpoint({ terminal: applied });

    render(<CategorizeWikiControl />);
    await user.click(screen.getByRole("button", { name: "Categorize wiki" }));

    await waitFor(
      () => expect(screen.getByText(/Categories updated/)).toBeInTheDocument(),
      { timeout: 4_000 },
    );
    const post = fetchMock.mock.calls.find(([, init]) => init?.method === "POST");
    expect(post?.[0]).toBe("/api/categorize");
    expect(JSON.parse(String(post?.[1]?.body))).toEqual({
      agentId: "codex",
      model: "gpt-5.6-sol",
      effort: "medium",
    });
    expect(router.refresh).toHaveBeenCalledOnce();
  });

  it("shows the run as in progress when it was started before this mount", async () => {
    // The bug this store exists for: start a run, navigate away, come back.
    // The button has to read the run off the server rather than its own state.
    stubRunEndpoint({ existing: snapshot() });

    render(<CategorizeWikiControl />);

    await waitFor(() =>
      expect(screen.getByRole("button", { name: /Categorizing/ })).toBeDisabled(),
    );
  });

  it("does not replay a finished run on mount", async () => {
    // A terminal snapshot belongs to whoever was watching when it finished;
    // adopting it here would refresh the router on every page load.
    const onApplied = vi.fn();
    stubRunEndpoint({ existing: applied });

    render(<CategorizeWikiControl onApplied={onApplied} />);

    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Categorize wiki" })).toBeEnabled(),
    );
    expect(router.refresh).not.toHaveBeenCalled();
    expect(onApplied).not.toHaveBeenCalled();
  });

  it("tells a surface holding its own view of the forest to re-read", async () => {
    // `router.refresh()` only re-renders server components. The Consolidate
    // proposal is client-fetched, so without this callback it kept showing
    // pre-categorize parents — and ADR-0050 changes which moves those Pages
    // are even allowed once they sit on a shelf.
    const user = userEvent.setup();
    const onApplied = vi.fn();
    stubRunEndpoint({
      terminal: snapshot({
        phase: "complete",
        result: {
          ok: true,
          status: "applied",
          created: [],
          reused: ["cat-0"],
          dissolved: [],
        },
      }),
    });

    render(<CategorizeWikiControl onApplied={onApplied} />);
    await user.click(screen.getByRole("button", { name: "Categorize wiki" }));

    await waitFor(() => expect(onApplied).toHaveBeenCalledOnce(), {
      timeout: 4_000,
    });
  });

  it("does not ask for a re-read when the pass changed nothing", async () => {
    const user = userEvent.setup();
    const onApplied = vi.fn();
    stubRunEndpoint({
      terminal: snapshot({
        phase: "complete",
        result: { ok: true, status: "skipped-small", pageCount: 4 },
      }),
    });

    render(<CategorizeWikiControl onApplied={onApplied} />);
    await user.click(screen.getByRole("button", { name: "Categorize wiki" }));

    await waitFor(
      () => expect(screen.getByText(/No changes needed/)).toBeInTheDocument(),
      { timeout: 4_000 },
    );
    expect(onApplied).not.toHaveBeenCalled();
  });

  it("surfaces a failed run", async () => {
    const user = userEvent.setup();
    stubRunEndpoint({
      terminal: snapshot({
        phase: "error",
        error: "Categorization requires a git repository with a HEAD commit.",
      }),
    });

    render(<CategorizeWikiControl />);
    await user.click(screen.getByRole("button", { name: "Categorize wiki" }));

    await waitFor(
      () =>
        expect(
          screen.getByText(/requires a git repository/),
        ).toBeInTheDocument(),
      { timeout: 4_000 },
    );
  });
});
