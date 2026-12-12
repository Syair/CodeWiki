import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Project } from "@/lib/projects/registry";
import type { ResolvedMember } from "@/lib/projects/workspaces";
import { scratchDir } from "@/test/scratch-dir";
import type { ProjectId } from "@/lib/wiki/placement/policy";
import type { ProjectCheckout, ProjectIdResolution } from "./project-checkouts";
import { searchDestination, searchWorkspace } from "./workspace-search";
import { newPageId } from "@/lib/wiki/page/id";
import { featureMapPath } from "@/lib/wiki/store/layout";
import { testFeature, testMap } from "@/test/feature-map";
import { stateChartPage } from "@/test/state-chart-page";
import { readCheckoutToken } from "./checkout-token";

const WIKI = ".codewiki";

type PageFixture = { id: string; title: string; body: string; capability?: string };

/** One Page of prose, optionally authoring one Capability with no captured hashes. */
function page(input: PageFixture): string {
  return [
    "---",
    `id: ${input.id}`,
    `title: ${input.title}`,
    "type: module",
    "generated_at_sha: abc1234",
    "references: []",
    ...(input.capability
      ? [
          "capabilities:",
          "  - path: src/cart.ts",
          "    symbol: computeCartTotal",
          `    purpose: ${input.capability}`,
          "    status: exported",
        ]
      : []),
    "---",
    "",
    `# ${input.title}`,
    "",
    "## Overview",
    "",
    input.body,
    "",
  ].join("\n");
}

let root = "";

/** A member repository under `root`, with one Page in its wiki. */
async function member(name: string, wikiPage: PageFixture | null): Promise<ResolvedMember> {
  const path = join(root, name);
  await mkdir(join(path, "src"), { recursive: true });
  await writeFile(
    join(path, "src", "cart.ts"),
    "export function computeCartTotal(prices: number[]): number {\n  return prices.reduce((a, b) => a + b, 0);\n}\n",
    "utf8",
  );
  if (wikiPage) {
    await mkdir(join(path, WIKI), { recursive: true });
    await writeFile(join(path, WIKI, `${wikiPage.id.toLowerCase()}.mdx`), page(wikiPage), "utf8");
  }
  const project: Project = { path, canonicalPath: path, name, addedAt: "2026-11-10T00:00:00.000Z" };
  return { identity: path, project };
}

beforeEach(async () => {
  root = await scratchDir("workspace-search-");
});

afterEach(async () => {
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});

describe("searchWorkspace", () => {
  it("finds map-only Features, Page titles and chart transitions without mixing their evidence", async () => {
    const store = await member("store", null);
    const mapDir = join(root, "store", WIKI);
    await mkdir(mapDir);
    const map = testMap(Array.from({ length: 7 }, (_, i) => testFeature(`Submit purchase ${i}`)));
    await writeFile(featureMapPath(mapDir), JSON.stringify(map));
    const auth = await member("auth", { id: newPageId(), title: "Submit purchase", body: "Other text." });
    const id = newPageId();
    await writeFile(join(root, "auth", WIKI, "signin.mdx"),
      stateChartPage().replace("---\n", `---\nid: ${id}\n`));
    const { members } = await searchWorkspace([store, auth], "Submit purchase");
    expect(members[0].features).toHaveLength(5);
    expect(members[0].features[0].url).toContain(map.features[0].featureId);
    expect(members[0].truncated).toContain("features");
    expect(members[0].pages).toEqual([]);
    expect(members[1].pages[0].pageTitle).toBe("Submit purchase");
    const chart = await searchWorkspace([auth], "error appears");
    expect(chart.members[0].charts[0]).toMatchObject({
      ownerPageId: id, focus: { kind: "transition", id: "reject" }, url: expect.stringContaining("transition=reject"),
    });
  });

  it("shows a damaged map beside successful Page matches", async () => {
    const auth = await member("auth", { id: newPageId(), title: "Cart", body: "Checkout." });
    await writeFile(featureMapPath(join(root, "auth", WIKI)), "{");
    const [result] = (await searchWorkspace([auth], "checkout")).members;
    expect(result.pages).toHaveLength(1);
    expect(result.failures).toContainEqual(expect.objectContaining({ search: "features" }));
  });

  it("answers one query from every member, each hit under its own member", async () => {
    const members = [
      await member("frontend", {
        id: "CART-UI",
        title: "Cart screen",
        body: "The cart screen posts the checkout form to the backend.",
        capability: "sum the prices of the items in a checkout cart",
      }),
      await member("backend", {
        id: "ORDERS",
        title: "Orders API",
        body: "The orders endpoint validates a checkout and enqueues a payment job.",
      }),
      await member("worker", {
        id: "PAYMENTS",
        title: "Payment worker",
        body: "The worker settles each checkout payment and retries on failure.",
      }),
    ];

    const { members: results } = await searchWorkspace(members, "checkout");

    expect(results.map((r) => r.name)).toEqual(["frontend", "backend", "worker"]);
    expect(results.map((r) => r.pages.map((hit) => hit.pageTitle))).toEqual([
      ["Cart screen"],
      ["Orders API"],
      ["Payment worker"],
    ]);
    expect(results.every((r) => r.gap === null && r.failures.length === 0)).toBe(true);
    // Each result names its member's source root.
    expect(results.map((r) => r.path)).toEqual(members.map((m) => m.project?.path));
    // The capability search ran against the member that authors one.
    expect(results[0].capabilities.map((hit) => hit.symbol)).toEqual(["computeCartTotal"]);
    expect(results[1].capabilities).toEqual([]);
  });

  it("still answers from the other members after one member's directory is moved away", async () => {
    const members = [
      await member("frontend", { id: "A", title: "Cart screen", body: "The checkout form." }),
      await member("backend", { id: "B", title: "Orders API", body: "Validates a checkout." }),
      await member("worker", { id: "C", title: "Payment worker", body: "Settles a checkout." }),
    ];
    await rm(join(root, "backend"), { recursive: true, force: true });

    const { members: results } = await searchWorkspace(members, "checkout");

    expect(results.map((r) => r.pages.length)).toEqual([1, 0, 1]);
    expect(results[1].gap).toEqual({
      kind: "source-missing",
      message: `Source root not found: ${join(root, "backend")}`,
    });
    expect(results[0].gap).toBeNull();
    expect(results[2].gap).toBeNull();
  });

  it("reports a member that is no longer registered, or has no wiki, as its gap", async () => {
    const noWiki = await member("backend", null);
    const unregistered: ResolvedMember = { identity: join(root, "gone"), project: null };

    const { members: results } = await searchWorkspace([unregistered, noWiki], "checkout");

    expect(results.map((r) => r.gap?.kind)).toEqual(["not-registered", "wiki-missing"]);
    expect(results[0]).toMatchObject({ name: "gone", path: null });
    // Read-only: a missing wiki is a gap, never a directory to create.
    await expect(stat(join(root, "backend", WIKI))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("keeps one failed search from hiding the other search or the other members", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const members = [
      await member("frontend", { id: "A", title: "Cart screen", body: "The checkout form." }),
      await member("backend", { id: "B", title: "Orders API", body: "Validates a checkout." }),
    ];
    const frontendPath = members[0].project?.path;

    const { members: results } = await searchWorkspace(members, "checkout", {
      searches: {
        capabilities: async (target) => {
          if (target.cwd === frontendPath) throw new Error("index unreadable: /secret/path");
          return [];
        },
      },
    });

    expect(results[0].pages).toHaveLength(1);
    expect(results[0].failures).toEqual([
      { search: "capabilities", message: "Capability search could not read this wiki" },
    ]);
    expect(results[1]).toMatchObject({ failures: [], gap: null });
    expect(results[1].pages).toHaveLength(1);
    // The thrown text is logged, not returned.
    expect(JSON.stringify(results)).not.toContain("/secret/path");
    expect(warn).toHaveBeenCalledOnce();
  });

  it("answers no members for a query with nothing to match on", async () => {
    const members = [await member("frontend", { id: "A", title: "Cart", body: "Checkout." })];
    expect(await searchWorkspace(members, "   ")).toEqual({ members: [] });
  });
});

describe("where a Workspace search hit opens", () => {
  const ID_A = "01M7PK86KVDGX0ZMQ0XSJ84VEA" as ProjectId;
  const ID_B = "01M7PK86KVDGX0ZMQ0XSJ84VEB" as ProjectId;

  it("retains the matching heading and query only on a checked, same-project reader path", () => {
    const base = `/p/${ID_A}/wiki/checkout`;
    const open = (url: string) => searchDestination("team", {
      memberId: "north", projectId: ID_A, checkout: "checked", url,
    }, "a & b");
    const target = new URL(open(base + "?h=What%20changed")!, "http://reader.local");
    expect(target.pathname).toBe(base);
    expect(Object.fromEntries(target.searchParams)).toEqual({
      h: "What changed", checkout: "checked", searchWorkspace: "team", searchMember: "north", q: "a & b",
    });
    for (const url of [
      "https://elsewhere.invalid" + base, "//elsewhere.invalid" + base,
      base.replace(ID_A, ID_B), base + "?checkout=other", base + "?q=other", base + "#bad",
      `/p/${ID_A}/wiki/../models`, base + "/../checkout", base + "/%2e%2e/checkout",
    ]) expect(open(url)).toBeNull();
  });

  async function withId(name: string, id: ProjectId | null): Promise<ResolvedMember> {
    const resolved = await member(name, { id: `${name.toUpperCase()}-1`, title: `${name} checkout`, body: "A checkout." });
    if (id) await writeFile(join(root, name, WIKI, "policy.json"), JSON.stringify({ project: { id } }), "utf8");
    return resolved;
  }

  const checkout = (m: ResolvedMember): ProjectCheckout => ({
    project: m.project!,
    wikiDir: join(m.project!.path, WIKI),
    reading: { kind: "absent" },
  });

  it("opens each member's hits under its own Project id, whichever project is current", async () => {
    const a = await withId("frontend", ID_A);
    const b = await withId("backend", ID_B);
    const byId = new Map([
      [ID_A, a],
      [ID_B, b],
    ]);
    const resolveProjectId = async (id: ProjectId): Promise<ProjectIdResolution> => ({
      kind: "resolved",
      checkout: checkout(byId.get(id)!),
    });

    const { members: results } = await searchWorkspace([a, b], "checkout", { resolveProjectId });
    expect(results[0].checkout).toBe(await readCheckoutToken(ID_A, {
      cwd: a.project!.path, wikiDir: join(a.project!.path, WIKI),
    }));
    expect(results.map((r) => [r.projectId, r.unopenable])).toEqual([
      [ID_A, null],
      [ID_B, null],
    ]);
  });

  it("discards mixed results if the wiki is replaced at the same path during search", async () => {
    const mine = await withId("mine", ID_A);
    const [result] = (await searchWorkspace([mine], "checkout", {
      resolveProjectId: async () => ({ kind: "resolved", checkout: checkout(mine) }),
      searches: { capabilities: async () => [], map: async () => ({ features: [], charts: [] }), pages: async ({ wikiDir }) => {
        await rename(wikiDir, wikiDir + "-previous");
        await mkdir(wikiDir);
        await writeFile(join(wikiDir, "policy.json"), JSON.stringify({ project: { id: ID_A } }));
        return [{ slug: "other", id: null, pageTitle: "Wrong checkout", passage: "wrong", heading: null, missing: [] }];
      } },
    })).members;
    expect(result).toMatchObject({ checkout: null, projectId: null, pages: [], unopenable: expect.stringMatching(/changed/) });
  });

  it("says so, and opens nothing, for a member with no Project id", async () => {
    const resolveProjectId = vi.fn();
    const { members: results } = await searchWorkspace([await withId("frontend", null)], "checkout", {
      resolveProjectId,
    });
    expect(results[0]).toMatchObject({ projectId: null, unopenable: expect.stringContaining("no Project id") });
    expect(resolveProjectId).not.toHaveBeenCalled();
  });

  it("opens nothing for a member whose Project id the registry gives to another checkout, or to several", async () => {
    const mine = await withId("frontend", ID_A);
    const other = await withId("frontend-copy", ID_A);

    const elsewhere = await searchWorkspace([mine], "checkout", {
      resolveProjectId: async () => ({ kind: "resolved", checkout: checkout(other) }),
    });
    expect(elsewhere.members[0]).toMatchObject({
      projectId: null,
      unopenable: expect.stringContaining(join(root, "frontend-copy")),
    });

    const several = await searchWorkspace([mine], "checkout", {
      resolveProjectId: async () => ({ kind: "ambiguous", checkouts: [checkout(mine), checkout(other)] }),
    });
    expect(several.members[0]).toMatchObject({
      projectId: null,
      unopenable: expect.stringContaining("Several registered checkouts"),
    });
  });
});
