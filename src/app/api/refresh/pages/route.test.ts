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
import type { RefreshPagesOptions } from "@/lib/wiki/page-refresh";

const REGISTERED: Project = {
  path: "/repo",
  name: "repo",
  addedAt: "2026-01-01T00:00:00.000Z",
};

const registry = vi.hoisted(() => ({
  getProjectByPath: vi.fn(),
  getCurrentProject: vi.fn(),
}));
const refresher = vi.hoisted(() => ({ refreshPages: vi.fn() }));

vi.mock("@/lib/projects/registry", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/projects/registry")>()),
  getProjectByPath: registry.getProjectByPath,
  getCurrentProject: registry.getCurrentProject,
}));
vi.mock("@/lib/wiki/page-refresh", () => ({ refreshPages: refresher.refreshPages }));
vi.mock("@/lib/agents", () => ({
  resolveAgent: (id: string) =>
    id === "claude"
      ? { ok: true, agent: { id: "claude", invoke: vi.fn() } }
      : { ok: false, reason: "unknown", message: `Unknown agent "${id}"` },
}));

const { POST } = await import("./route");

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
  refresher.refreshPages.mockResolvedValue({ results: {}, metrics: {} });
});

describe("POST /api/refresh/pages", () => {
  it("refreshes the requested pages against the current project", async () => {
    const res = await POST(post(ok(["alpha", "beta"])));

    expect(res.status).toBe(200);
    const opts = refresher.refreshPages.mock.calls[0][0] as RefreshPagesOptions;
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
    expect(refresher.refreshPages).not.toHaveBeenCalled();
  });

  it("rejects a non-string slug without throwing", async () => {
    const res = await POST(post({ slugs: [42], agentId: "claude" }));
    expect(res.status).toBe(400);
    expect(refresher.refreshPages).not.toHaveBeenCalled();
  });

  it("requires at least one slug", async () => {
    expect((await POST(post(ok([])))).status).toBe(400);
    expect((await POST(post({ agentId: "claude" }))).status).toBe(400);
    expect(refresher.refreshPages).not.toHaveBeenCalled();
  });

  it("bounds the run rather than accepting an unbounded slug list", async () => {
    // Each slug costs an agent generation, and this body is caller-supplied.
    const tooMany = Array.from({ length: 501 }, (_, i) => `page-${i}`);
    const res = await POST(post(ok(tooMany)));

    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: expect.stringContaining("500") });
    expect(refresher.refreshPages).not.toHaveBeenCalled();
  });

  it("accepts a list at the bound, so a large real wiki still refreshes", async () => {
    const res = await POST(post(ok(Array.from({ length: 500 }, (_, i) => `page-${i}`))));
    expect(res.status).toBe(200);
  });

  it("requires an agent and reports an unknown one", async () => {
    expect((await POST(post({ slugs: ["alpha"] }))).status).toBe(400);
    expect((await POST(post({ slugs: ["alpha"], agentId: "nope" }))).status).toBe(404);
    expect(refresher.refreshPages).not.toHaveBeenCalled();
  });

  it("409s a cwd that names no registered project instead of writing there", async () => {
    const res = await POST(post({ ...ok(), cwd: "C:\\Users\\Yang" }));

    expect(res.status).toBe(409);
    expect(refresher.refreshPages).not.toHaveBeenCalled();
  });

  it("threads the request signal so a disconnect stops the run", async () => {
    const abort = new AbortController();
    await POST(post(ok(), abort.signal));

    const opts = refresher.refreshPages.mock.calls[0][0] as RefreshPagesOptions;
    expect(opts.abortSignal).toBeInstanceOf(AbortSignal);
    expect(opts.abortSignal!.aborted).toBe(false);
    abort.abort();
    expect(opts.abortSignal!.aborted).toBe(true);
  });

  it("400s a malformed body instead of throwing a raw parse error", async () => {
    const res = await POST(
      new Request("http://localhost/api/refresh/pages", { method: "POST", body: "{not json" }),
    );
    expect(res.status).toBe(400);
  });
});
