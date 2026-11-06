import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { AreaRefreshPreview } from "@/lib/wiki/consolidation/refresh-areas-service";
import { RefreshAreasView } from "./refresh-areas-workflow";

/**
 * COD-202 — Refresh Areas as its own workflow: strategy, preview token,
 * selection, apply, error, and completion, none of which touch Standard
 * Consolidation's state machine. It stays reachable only through the gated
 * Consolidation surface, so the apply request below is still a review-gated
 * structural write.
 */

const router = vi.hoisted(() => ({ refresh: vi.fn(), push: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => router }));
vi.mock("../use-agents", () => ({
  useAgents: () => ({
    agents: [{ id: "codex", available: true }],
    agentId: "codex",
    model: "gpt-5.6-sol",
    effort: "medium",
    loadError: null,
  }),
}));

function preview(over: Partial<AreaRefreshPreview> = {}): AreaRefreshPreview {
  return {
    token: "tok-abc",
    strategy: "assign",
    beforeUnmapped: 3,
    afterUnmapped: 0,
    assignments: [
      { path: "src/a.ts", areaId: "AREA1", areaTitle: "Drift", weight: 4 },
      { path: "src/b.ts", areaId: "AREA1", areaTitle: "Drift", weight: 2 },
    ],
    newAreas: [{ key: "new-0", files: ["src/c.ts"] }],
    namedNewAreas: [
      { key: "new-0", title: "Coverage", purpose: "Coverage accounting.", files: ["src/c.ts"] },
    ],
    reclusteredAreas: [],
    dissolvedAreas: [],
    possiblyMisparentedPages: [],
    ...over,
  } as unknown as AreaRefreshPreview;
}

type Post = { op: string; body: Record<string, unknown> };

let posts: Post[];
let responder: (op: string) => Response | Promise<Response>;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

beforeEach(() => {
  posts = [];
  responder = (op) =>
    op === "refresh-areas-preview"
      ? json({ ok: true, preview: preview() })
      : json({
          ok: true,
          result: {
            assigned: 2,
            created: [{ id: "N1", slug: "coverage", title: "Coverage" }],
            refreshed: [],
            dissolved: [],
            beforeUnmapped: 3,
            afterUnmapped: 0,
            coverage: { files: 10, documented: 4, mapped: 6, unmapped: 0 },
            areas: [],
          },
        });
  vi.stubGlobal("fetch", async (_input: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    posts.push({ op: String(body.op), body });
    return responder(String(body.op));
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

const buildPreview = async (user: ReturnType<typeof userEvent.setup>) => {
  await user.click(screen.getByRole("button", { name: /Build preview/i }));
  await screen.findByText(/File assignments \(2\)/);
};

describe("Refresh Areas workflow", () => {
  it("previews the selected strategy and pre-selects every proposed change", async () => {
    const user = userEvent.setup();
    render(<RefreshAreasView />);
    await buildPreview(user);

    expect(posts[0].body).toMatchObject({
      op: "refresh-areas-preview",
      strategy: "assign",
      agentId: "codex",
    });
    // Everything the preview proposes starts checked; the reviewer opts out.
    for (const box of screen.getAllByRole("checkbox")) {
      expect(box).toBeChecked();
    }
  });

  it("re-previews under the strategy the user picked", async () => {
    const user = userEvent.setup();
    render(<RefreshAreasView />);
    await user.click(screen.getByRole("button", { name: /Re-cluster everything/i }));
    await user.click(screen.getByRole("button", { name: /Build preview/i }));

    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0].body).toMatchObject({ strategy: "recluster" });
  });

  it("locks strategy switches while previewing and applying deferred responses", async () => {
    let resolvePreview!: (response: Response) => void;
    let resolveApply!: (response: Response) => void;
    responder = (op) => {
      if (op === "refresh-areas-preview") {
        return new Promise<Response>((resolve) => {
          resolvePreview = resolve;
        });
      }
      return new Promise<Response>((resolve) => {
        resolveApply = resolve;
      });
    };

    const user = userEvent.setup();
    render(<RefreshAreasView />);
    await user.click(screen.getByRole("button", { name: /Build preview/i }));

    const recluster = screen.getByRole("button", { name: /Re-cluster everything/i });
    expect(recluster).toBeDisabled();
    await user.click(recluster);
    expect(posts[0].body.strategy).toBe("assign");

    resolvePreview(json({ ok: true, preview: preview() }));
    await screen.findByText(/File assignments \(2\)/);

    await user.click(screen.getByRole("button", { name: /Apply/i }));
    expect(recluster).toBeDisabled();
    await user.click(recluster);
    expect(posts[1].body).toMatchObject({
      op: "refresh-areas-apply",
      strategy: "assign",
    });

    resolveApply(
      json({
        ok: true,
        result: {
          assigned: 2,
          created: [],
          refreshed: [],
          dissolved: [],
          beforeUnmapped: 3,
          afterUnmapped: 0,
          coverage: { files: 10, documented: 4, mapped: 6, unmapped: 0 },
          areas: [],
        },
      }),
    );
    await waitFor(() => expect(router.refresh).toHaveBeenCalledTimes(1));
  });

  it("discards a built preview when the strategy changes", async () => {
    const user = userEvent.setup();
    render(<RefreshAreasView />);
    await buildPreview(user);

    await user.click(screen.getByRole("button", { name: /Re-cluster everything/i }));
    // A preview describes one strategy's delta; it cannot survive a switch.
    expect(screen.queryByText(/File assignments/)).toBeNull();
    expect(
      screen.getByText(/Choose a strategy, then build the current partition delta/),
    ).toBeVisible();
  });

  it("applies only what is still selected, under the preview's token", async () => {
    const user = userEvent.setup();
    render(<RefreshAreasView />);
    await buildPreview(user);

    // Drop one file assignment before applying.
    await user.click(screen.getAllByRole("checkbox")[0]);
    await user.click(screen.getByRole("button", { name: /Apply/i }));

    await waitFor(() => expect(posts).toHaveLength(2));
    const apply = posts[1].body;
    expect(apply).toMatchObject({
      op: "refresh-areas-apply",
      strategy: "assign",
      // The token pins the apply to the exact plan the reviewer saw.
      token: "tok-abc",
    });
    expect(apply.selectedAssignments).toEqual(["src/b.ts"]);
    expect(apply.selectedNewAreas).toEqual(["new-0"]);
  });

  it("reports a failed preview without leaving the workflow mid-state", async () => {
    responder = () => json({ error: "No import graph available" }, 500);
    const user = userEvent.setup();
    render(<RefreshAreasView />);
    await user.click(screen.getByRole("button", { name: /Build preview/i }));

    expect(await screen.findByText("No import graph available")).toBeVisible();
    expect(screen.queryByText(/File assignments/)).toBeNull();
  });

  it("reports a failed apply and never claims completion", async () => {
    const user = userEvent.setup();
    render(<RefreshAreasView />);
    await buildPreview(user);

    responder = () => json({ error: "Preview is stale" }, 409);
    await user.click(screen.getByRole("button", { name: /Apply/i }));

    expect(await screen.findByText("Preview is stale")).toBeVisible();
    expect(router.refresh).not.toHaveBeenCalled();
  });

  it("shows the completed delta and refreshes the router", async () => {
    const user = userEvent.setup();
    render(<RefreshAreasView />);
    await buildPreview(user);
    await user.click(screen.getByRole("button", { name: /Apply/i }));

    await waitFor(() => expect(router.refresh).toHaveBeenCalledTimes(1));
    expect(screen.queryByText(/File assignments/)).toBeNull();
  });
});
