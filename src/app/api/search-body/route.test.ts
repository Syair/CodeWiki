import { beforeEach, describe, expect, it, vi } from "vitest";
import type { BodyHit } from "@/lib/wiki/search/body-search";

const target = vi.hoisted(() => ({ resolveAppWikiTarget: vi.fn() }));
const search = vi.hoisted(() => ({ pageBodyHits: vi.fn() }));

vi.mock("@/lib/wiki/runtime/target", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/wiki/runtime/target")>()),
  resolveAppWikiTarget: target.resolveAppWikiTarget,
}));

vi.mock("@/lib/wiki/search/body-search", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/wiki/search/body-search")>()),
  pageBodyHits: search.pageBodyHits,
}));

const { GET, MAX_BODY_RESULTS } = await import("./route");
const { MAX_BODY_QUERY_CHARS } = await import("@/lib/wiki/search/body-search");

const hit = (slug: string): BodyHit => ({
  id: slug.toUpperCase(),
  slug,
  pageTitle: slug,
  heading: "Section",
  passage: "…a matching passage…",
  missing: [],
});

const get = (query: string, headers: Record<string, string> = {}) =>
  new Request(
    `http://localhost/api/search-body?q=${encodeURIComponent(query)}`,
    { headers },
  );

beforeEach(() => {
  vi.clearAllMocks();
  target.resolveAppWikiTarget.mockResolvedValue({
    cwd: "/repo",
    wikiDir: "/repo/.codewiki",
  });
  search.pageBodyHits.mockResolvedValue([hit("drift"), hit("lag")]);
});

describe("GET /api/search-body", () => {
  it("returns ranked hits for a query", async () => {
    const res = await GET(get("drift repair"));
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({ hits: [hit("drift"), hit("lag")] });
    expect(search.pageBodyHits).toHaveBeenCalledWith(
      "/repo/.codewiki",
      "drift repair",
      { limit: MAX_BODY_RESULTS },
    );
  });

  it("answers a blank query without touching the wiki", async () => {
    const res = await GET(get("   "));
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({ hits: [] });
    expect(target.resolveAppWikiTarget).not.toHaveBeenCalled();
    expect(search.pageBodyHits).not.toHaveBeenCalled();
  });

  it("truncates an over-long query before it reaches the matcher", async () => {
    await GET(get("x".repeat(MAX_BODY_QUERY_CHARS + 50)));
    expect(search.pageBodyHits).toHaveBeenCalledWith(
      "/repo/.codewiki",
      "x".repeat(MAX_BODY_QUERY_CHARS),
      { limit: MAX_BODY_RESULTS },
    );
  });

  it("revalidates an unchanged result as 304", async () => {
    const first = await GET(get("drift"));
    const etag = first.headers.get("ETag");
    expect(etag).toBeTruthy();

    const second = await GET(get("drift", { "if-none-match": etag! }));
    expect(second.status).toBe(304);
    expect(second.headers.get("ETag")).toBe(etag);
  });

  it("gives a different result a different ETag", async () => {
    const first = await GET(get("drift"));
    search.pageBodyHits.mockResolvedValue([hit("coverage")]);
    const second = await GET(get("coverage"));
    expect(second.headers.get("ETag")).not.toBe(first.headers.get("ETag"));
  });
});
