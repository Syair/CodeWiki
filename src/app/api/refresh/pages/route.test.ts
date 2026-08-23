/**
 * The batch-refresh boundary.
 *
 * Everything this route validates guards a write into the user's committed
 * pages: a slug becomes `join(wikiDir, ...)`, a `cwd` becomes both the wiki
 * write root and a spawned agent's working directory, and the slug list sizes
 * the run. None of it had a test.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Project } from "@/lib/projects/registry";
import type { StartRefreshRunInput } from "@/lib/wiki/refresh-run";

const REGISTERED: Project = {
  path: "/repo",
  name: "repo",
  addedAt: "2026-01-01T00:00:00.000Z",
};

const registry = vi.hoisted(() => ({
  getProjectByPath: vi.fn(),
  getCurrentProject: vi.fn(),
}));
const runs = vi.hoisted(() => ({
  startRefreshRun: vi.fn(),
  getRefreshRun: vi.fn(),
  cancelRefreshRun: vi.fn(),
}));

vi.mock("@/lib/projects/registry", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/projects/registry")>()),
  getProjectByPath: registry.getProjectByPath,
  getCurrentProject: registry.getCurrentProject,
}));
vi.mock("@/lib/wiki/refresh-run", () => runs);
vi.mock("@/lib/agents", () => ({
  resolveAgent: ({ agentId }: { agentId?: string }) =>
    agentId === "claude"
      ? { ok: true, agent: { id: "claude", invoke: vi.fn() } }
      : { ok: false, reason: "unknown", message: `Unknown agent "${agentId}"` },
}));

const { POST, GET, DELETE } = await import("./route");

function post(body: unknown, signal?: AbortSignal): Request {
  return new Request("http://localhost/api/refresh/pages", {
    method: "POST",
    body: JSON.stringify(body),
    ...(signal ? { signal } : {}),
  });
}

const ok = (slugs: string[] = ["alpha"]) => ({ slugs, agentId: "claude" });

beforeEach(() => {
  vi.clearAllMocks();
  registry.getCurrentProject.mockResolvedValue(REGISTERED);
  registry.getProjectByPath.mockImplementation(async (path: string) =>
    path === REGISTERED.path ? REGISTERED : null,
  );
  runs.startRefreshRun.mockReturnValue({
    ok: true,
    snapshot: {
      id: "refresh-1",
      projectPath: REGISTERED.path,
      phase: "running",
      pages: [{ slug: "alpha", status: "queued" }],
    },
  });
  runs.getRefreshRun.mockReturnValue(null);
  runs.cancelRefreshRun.mockReturnValue(null);
});

describe("POST /api/refresh/pages", () => {
  it("refreshes the requested pages against the current project", async () => {
    const res = await POST(post(ok(["alpha", "beta"])));

    expect(res.status).toBe(202);
    const opts = runs.startRefreshRun.mock.calls[0][0] as StartRefreshRunInput;
    expect(opts.slugs).toEqual(["alpha", "beta"]);
    expect(opts.cwd).toBe(REGISTERED.path);
  });

  it("rejects a slug that could escape the wiki directory", async () => {
    // isValidSlug is the containment guard; the route must run it before the
    // slug reaches a path join downstream.
    for (const slug of ["../evil", "a/b", "", ".hidden", "graph"]) {
      const res = await POST(post(ok([slug])));
      expect(res.status, `expected ${JSON.stringify(slug)} to be refused`).toBe(400);
    }
    expect(runs.startRefreshRun).not.toHaveBeenCalled();
  });

  it("rejects a non-string slug without throwing", async () => {
    const res = await POST(post({ slugs: [42], agentId: "claude" }));
    expect(res.status).toBe(400);
    expect(runs.startRefreshRun).not.toHaveBeenCalled();
  });

  it("requires at least one slug", async () => {
    expect((await POST(post(ok([])))).status).toBe(400);
    expect((await POST(post({ agentId: "claude" }))).status).toBe(400);
    expect(runs.startRefreshRun).not.toHaveBeenCalled();
  });

  it("bounds the run rather than accepting an unbounded slug list", async () => {
    // Each slug costs an agent generation, and this body is caller-supplied.
    const tooMany = Array.from({ length: 501 }, (_, i) => `page-${i}`);
    const res = await POST(post(ok(tooMany)));

    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: expect.stringContaining("500") });
    expect(runs.startRefreshRun).not.toHaveBeenCalled();
  });

  it("accepts a list at the bound, so a large real wiki still refreshes", async () => {
    const res = await POST(post(ok(Array.from({ length: 500 }, (_, i) => `page-${i}`))));
    expect(res.status).toBe(202);
  });

  it("requires an agent and reports an unknown one", async () => {
    expect((await POST(post({ slugs: ["alpha"] }))).status).toBe(400);
    expect((await POST(post({ slugs: ["alpha"], agentId: "nope" }))).status).toBe(404);
    expect(runs.startRefreshRun).not.toHaveBeenCalled();
  });

  it("409s a cwd that names no registered project instead of writing there", async () => {
    const res = await POST(post({ ...ok(), cwd: "C:\\Users\\Yang" }));

    expect(res.status).toBe(409);
    expect(runs.startRefreshRun).not.toHaveBeenCalled();
  });

  it("does not bind the server-owned run to the browser request signal", async () => {
    const abort = new AbortController();
    await POST(post(ok(), abort.signal));

    const opts = runs.startRefreshRun.mock.calls[0][0] as StartRefreshRunInput & {
      abortSignal?: AbortSignal;
    };
    expect(opts.abortSignal).toBeUndefined();
    abort.abort();
  });

  it("starts a resumable batch without holding the browser request open", async () => {
    const responsePromise = POST(post(ok(["alpha", "beta"])));
    let settled = false;
    void responsePromise.then(() => {
      settled = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(settled).toBe(true);
    expect((await responsePromise).status).toBe(202);
  });

  it("rejects a second start while the existing run remains available", async () => {
    runs.startRefreshRun.mockReturnValue({
      ok: false,
      snapshot: { id: "refresh-existing", phase: "running" },
    });

    const res = await POST(post(ok()));

    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({
      error: "A Page refresh run is already in progress",
    });
  });

  it("returns the latest run so a browser reload can resume polling", async () => {
    runs.getRefreshRun.mockReturnValue({ id: "refresh-1", phase: "running" });

    const res = await GET(new Request("http://localhost/api/refresh/pages"));

    expect(await res.json()).toEqual({ run: { id: "refresh-1", phase: "running" } });
    expect(runs.getRefreshRun).toHaveBeenCalledWith(REGISTERED.path);
  });

  it("cancels through the server run instead of aborting a fetch", async () => {
    runs.cancelRefreshRun.mockReturnValue({ id: "refresh-1", phase: "cancelling" });

    const res = await DELETE(
      new Request("http://localhost/api/refresh/pages", { method: "DELETE" }),
    );

    expect(await res.json()).toEqual({
      run: { id: "refresh-1", phase: "cancelling" },
    });
    expect(runs.cancelRefreshRun).toHaveBeenCalledWith(REGISTERED.path);
  });

  it("400s a malformed body instead of throwing a raw parse error", async () => {
    const res = await POST(
      new Request("http://localhost/api/refresh/pages", { method: "POST", body: "{not json" }),
    );
    expect(res.status).toBe(400);
  });
});
