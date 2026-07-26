import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  type SearchEntry,
  type SearchIndexPayload,
  unpackSearchIndex,
} from "@/lib/wiki/search-payload";

const target = vi.hoisted(() => ({ resolveAppWikiTarget: vi.fn() }));
const index = vi.hoisted(() => ({ buildSearchIndex: vi.fn() }));

vi.mock("@/lib/wiki/target", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/wiki/target")>()),
  resolveAppWikiTarget: target.resolveAppWikiTarget,
}));

vi.mock("@/lib/wiki/search-index", () => ({
  buildSearchIndex: index.buildSearchIndex,
}));

const { GET } = await import("./route");

const page = (n: number): SearchEntry => ({
  kind: "page",
  id: `p${n}`,
  slug: `page-${n}`,
  title: `Page ${n}`,
  type: "flow",
});

const reference = (n: number): SearchEntry => ({
  kind: "reference",
  id: `p${n}`,
  slug: `page-${n}`,
  pageTitle: `Page ${n}`,
  label: `src/f${n}.ts`,
});

const get = (headers: Record<string, string> = {}) =>
  new Request("http://localhost/api/search-index", { headers });

beforeEach(() => {
  vi.clearAllMocks();
  target.resolveAppWikiTarget.mockResolvedValue({ cwd: "/repo", wikiDir: "/repo/.codewiki" });
  index.buildSearchIndex.mockResolvedValue([page(1), page(2), reference(1)]);
});

describe("GET /api/search-index", () => {
  it("serves the corpus with a revalidatable ETag", async () => {
    const res = await GET(get());

    expect(res.status).toBe(200);
    expect(res.headers.get("ETag")).toMatch(/^".+"$/);
    expect(res.headers.get("Cache-Control")).toBe("private, no-cache");
    const body = (await res.json()) as {
      index: SearchIndexPayload;
      truncated: boolean;
    };
    expect(unpackSearchIndex(body.index)).toHaveLength(3);
    expect(body.truncated).toBe(false);
  });

  it("answers 304 with no body when the corpus is unchanged", async () => {
    const etag = (await GET(get())).headers.get("ETag")!;

    const res = await GET(get({ "if-none-match": etag }));

    expect(res.status).toBe(304);
    expect(await res.text()).toBe("");
  });

  it("re-ships the index once the corpus changes", async () => {
    const etag = (await GET(get())).headers.get("ETag")!;
    index.buildSearchIndex.mockResolvedValue([page(1), page(2), page(3), reference(1)]);

    const res = await GET(get({ "if-none-match": etag }));

    expect(res.status).toBe(200);
  });

  it("bounds an oversized corpus, shedding reference rows before pages", async () => {
    const entries = [
      ...Array.from({ length: 30_000 }, (_, i) => reference(i)),
      ...Array.from({ length: 20 }, (_, i) => page(i)),
    ];
    index.buildSearchIndex.mockResolvedValue(entries);

    const res = await GET(get());
    const body = (await res.json()) as {
      index: SearchIndexPayload;
      truncated: boolean;
    };
    const unpacked = unpackSearchIndex(body.index);

    expect(body.truncated).toBe(true);
    expect(unpacked).toHaveLength(40);
    expect(unpacked.filter((e) => e.kind === "page")).toHaveLength(20);
    expect(unpacked.filter((e) => e.kind === "reference")).toHaveLength(20);
  });
});
