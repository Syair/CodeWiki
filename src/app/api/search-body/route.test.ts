import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { scratchDir } from "@/test/scratch-dir";
import { writePage } from "@/test/page-file";

/**
 * The route over a real wiki dir. Only the project lookup is stubbed (it
 * reads the machine-local registry); an empty `wikiDir` stands for "no
 * project registered", which the real lookup answers with a 409.
 */
const state = vi.hoisted(() => ({ cwd: "", wikiDir: "" }));

vi.mock("@/app/api/preamble", async () => {
  const { HttpError } = await import("@/app/api/http-errors");
  return {
    requireProjectTarget: async () => {
      if (!state.wikiDir) throw new HttpError(409, "No current project");
      return { cwd: state.cwd, wikiDir: state.wikiDir };
    },
  };
});

const { GET, MAX_BODY_RESULTS } = await import("./route");
const { MAX_BODY_QUERY_CHARS } = await import("@/lib/wiki/search/body-search");

function page(slug: string, prose: string): string {
  return [
    "---",
    `id: ${slug.toUpperCase().replace(/-/g, "_")}`,
    `title: ${slug}`,
    "type: module",
    "generated_at_sha: abc1234",
    "references: []",
    "---",
    "",
    "## Section",
    "",
    prose,
    "",
  ].join("\n");
}

const get = (query: string, headers: Record<string, string> = {}) =>
  new Request(
    `http://localhost/api/search-body?q=${encodeURIComponent(query)}`,
    { headers },
  );

async function hitsFor(query: string): Promise<{ slug: string; heading: string | null }[]> {
  const res = await GET(get(query));
  expect(res.status).toBe(200);
  return ((await res.json()) as { hits: { slug: string; heading: string | null }[] }).hits;
}

beforeEach(async () => {
  state.cwd = await scratchDir("search-body-route-");
  state.wikiDir = join(state.cwd, ".codewiki");
  await mkdir(state.wikiDir, { recursive: true });
  await writePage("repair-flow", page("repair-flow", "A drift repair rewrites the stale anchor."), {
    wikiDir: state.wikiDir,
  });
  await writePage("lag-accounting", page("lag-accounting", "Lag counts trunk commits since the anchor."), {
    wikiDir: state.wikiDir,
  });
});

afterEach(async () => {
  await rm(state.cwd, { recursive: true, force: true });
  state.cwd = "";
  state.wikiDir = "";
});

describe("GET /api/search-body", () => {
  it("answers a query with the Pages whose prose matches it", async () => {
    expect(await hitsFor("drift repair")).toEqual([
      expect.objectContaining({ slug: "repair-flow", heading: "Section" }),
    ]);
  });

  it("answers a blank query without resolving a project", async () => {
    state.wikiDir = "";

    const res = await GET(get("   "));

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({ hits: [] });
    // The same lookup a real query needs is a 409 here.
    expect((await GET(get("drift"))).status).toBe(409);
  });

  it("caps the hits one query answers with", async () => {
    for (let i = 0; i < MAX_BODY_RESULTS + 2; i++) {
      await writePage(`anchor-${i}`, page(`anchor-${i}`, "Every one of these names the anchor."), {
        wikiDir: state.wikiDir,
      });
    }

    expect(await hitsFor("anchor")).toHaveLength(MAX_BODY_RESULTS);
  });

  it("matches an over-long query on its first MAX_BODY_QUERY_CHARS characters", async () => {
    // Every token must match, so a token past the cap that matched nothing
    // would empty the result if it still counted.
    const query = `drift${" ".repeat(MAX_BODY_QUERY_CHARS)}nowhere-in-the-wiki`;

    expect((await hitsFor(query)).map((hit) => hit.slug)).toEqual(["repair-flow"]);
  });

  it("revalidates an unchanged result as 304", async () => {
    const first = await GET(get("drift"));
    const etag = first.headers.get("ETag");
    expect(etag).toMatch(/^".+"$/);

    const second = await GET(get("drift", { "if-none-match": etag! }));
    expect(second.status).toBe(304);
    expect(second.headers.get("ETag")).toBe(etag);
  });

  it("re-ships a query once a Page written since changes its answer", async () => {
    const etag = (await GET(get("anchor"))).headers.get("ETag")!;
    await writePage("anchor-new", page("anchor-new", "A new anchor page."), {
      wikiDir: state.wikiDir,
    });

    const res = await GET(get("anchor", { "if-none-match": etag }));

    expect(res.status).toBe(200);
    expect(res.headers.get("ETag")).not.toBe(etag);
  });
});
