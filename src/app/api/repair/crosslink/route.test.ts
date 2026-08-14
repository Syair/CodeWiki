/**
 * The cross-link repair boundary.
 *
 * This route rewrites a committed page in place from a caller-supplied slug and
 * link title, so its validation is the only thing between a wire request and an
 * overwrite of the user's prose. It had no test.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RoutingMap } from "@/lib/wiki/routing-map";

const wikiDir = "/repo/.codewiki";

const target = vi.hoisted(() => ({ resolveAppWikiTarget: vi.fn() }));
const reader = vi.hoisted(() => ({ readPage: vi.fn(), isValidSlug: vi.fn() }));
const routing = vi.hoisted(() => ({
  loadOrBuildRoutingMap: vi.fn(),
  writeRoutingMap: vi.fn(),
  reportRoutingMapRebuildFailure: vi.fn(),
}));
const writer = vi.hoisted(() => ({ writePage: vi.fn() }));

vi.mock("@/lib/wiki/target", () => ({ resolveAppWikiTarget: target.resolveAppWikiTarget }));
vi.mock("@/lib/wiki/read", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/wiki/read")>()),
  readPage: reader.readPage,
}));
vi.mock("@/lib/wiki/routing-map", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/wiki/routing-map")>()),
  loadOrBuildRoutingMap: routing.loadOrBuildRoutingMap,
  writeRoutingMap: routing.writeRoutingMap,
  reportRoutingMapRebuildFailure: routing.reportRoutingMapRebuildFailure,
}));
vi.mock("@/lib/wiki/write", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/wiki/write")>()),
  writePage: writer.writePage,
}));
// Re-entrant in production; here it just has to run the critical section.
vi.mock("@/lib/wiki/expand-lock", () => ({
  withWikiWrite: (_dir: string, fn: () => Promise<unknown>) => fn(),
}));

const { POST } = await import("./route");

function post(body: unknown): Request {
  return new Request("http://localhost/api/repair/crosslink", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

const source = ["# Login flow", "", 'See <CrossLink page="Old Target" /> for details.', ""].join("\n");

const map = {
  pages: [{ id: "P1", slug: "login-flow", title: "Login flow" }, { id: "P2", slug: "new", title: "New Target" }],
} as unknown as RoutingMap;

beforeEach(() => {
  vi.clearAllMocks();
  target.resolveAppWikiTarget.mockResolvedValue({ cwd: "/repo", wikiDir });
  reader.readPage.mockResolvedValue({ slug: "login-flow", source, path: `${wikiDir}/login-flow.mdx` });
  routing.loadOrBuildRoutingMap.mockResolvedValue(map);
  routing.writeRoutingMap.mockResolvedValue(undefined);
  writer.writePage.mockResolvedValue({ slug: "login-flow", path: `${wikiDir}/login-flow.mdx` });
});

describe("POST /api/repair/crosslink", () => {
  it("re-points a link to an existing page and rebuilds the map", async () => {
    const res = await POST(post({ slug: "login-flow", from: "Old Target", to: "New Target" }));

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, count: 1 });
    expect(writer.writePage).toHaveBeenCalledTimes(1);
    expect(writer.writePage.mock.calls[0][1]).toContain("New Target");
    expect(routing.writeRoutingMap).toHaveBeenCalledWith(wikiDir);
  });

  it("removes the link when `to` is null", async () => {
    const res = await POST(post({ slug: "login-flow", from: "Old Target", to: null }));

    expect(res.status).toBe(200);
    expect(writer.writePage.mock.calls[0][1]).not.toContain("CrossLink");
  });

  it("logs a failed best-effort rebuild without turning the repair into a write failure", async () => {
    routing.writeRoutingMap.mockRejectedValueOnce(new Error("index lock"));
    const res = await POST(post({ slug: "login-flow", from: "Old Target", to: null }));

    expect(res.status).toBe(200);
    expect(routing.reportRoutingMapRebuildFailure).toHaveBeenCalledWith(
      `api/repair/crosslink "login-flow"`,
      expect.any(Error),
    );
  });

  it("refuses a slug that could escape the wiki directory, before any read", async () => {
    for (const slug of ["../evil", "a/b", ".hidden", "graph"]) {
      const res = await POST(post({ slug, from: "Old Target", to: null }));
      expect(res.status, `expected ${JSON.stringify(slug)} to be refused`).toBe(400);
    }
    expect(reader.readPage).not.toHaveBeenCalled();
    expect(writer.writePage).not.toHaveBeenCalled();
  });

  it("400s a body that fails the schema rather than throwing", async () => {
    for (const body of [{}, { slug: "login-flow" }, { slug: "", from: "x", to: null }, { slug: "a", from: "", to: null }]) {
      expect((await POST(post(body))).status).toBe(400);
    }
    expect(writer.writePage).not.toHaveBeenCalled();
  });

  it("400s malformed JSON rather than throwing a raw parse error", async () => {
    const res = await POST(
      new Request("http://localhost/api/repair/crosslink", { method: "POST", body: "{not json" }),
    );
    expect(res.status).toBe(400);
  });

  it("404s a page that does not exist", async () => {
    reader.readPage.mockResolvedValue(null);
    const res = await POST(post({ slug: "missing", from: "Old Target", to: null }));

    expect(res.status).toBe(404);
    expect(writer.writePage).not.toHaveBeenCalled();
  });

  it("refuses to re-point at a title no page has", async () => {
    // Re-pointing to a missing page would move the dangling link, not fix it.
    const res = await POST(post({ slug: "login-flow", from: "Old Target", to: "Nowhere" }));

    expect(res.status).toBe(400);
    expect(writer.writePage).not.toHaveBeenCalled();
  });

  it("409s when the link is already gone, and writes nothing", async () => {
    // The page changed under the caller — a stale repair panel must not
    // silently rewrite it.
    const res = await POST(post({ slug: "login-flow", from: "Not Present", to: "New Target" }));

    expect(res.status).toBe(409);
    expect(writer.writePage).not.toHaveBeenCalled();
  });

  it("500s a failed write instead of reporting success", async () => {
    writer.writePage.mockRejectedValue(
      new Error("EACCES: open 'C:\\Users\\someone\\repo\\.codewiki\\login-flow.mdx'"),
    );
    const res = await POST(post({ slug: "login-flow", from: "Old Target", to: null }));

    expect(res.status).toBe(500);
    // A write failure here is a path, a permission, a device — none of which the
    // client needs, and all of which describe the host filesystem.
    const body = (await res.json()) as { error: string; ref: string };
    expect(body.error).toBe(`Internal server error (ref ${body.ref})`);
    expect(JSON.stringify(body)).not.toContain("Users");
    expect(body.ref).toMatch(/^[0-9a-f]{8}$/);
  });
});
