import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Project } from "@/lib/projects/registry";
import type { ResolvedMember } from "@/lib/projects/workspaces";
import { scratchDir } from "@/test/scratch-dir";
import { searchWorkspace } from "./workspace-search";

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
    // Each result carries the source root a click switches to.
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
