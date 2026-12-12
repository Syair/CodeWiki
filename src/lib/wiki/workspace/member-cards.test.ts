import { cp, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { addProject, loadRegistry } from "@/lib/projects/registry";
import type { ResolvedMember } from "@/lib/projects/workspaces";
import { newFeatureId } from "@/lib/wiki/feature-map/id";
import type { ProjectId } from "@/lib/wiki/placement/policy";
import { establishProjectId } from "@/lib/wiki/publication/project-id";
import { WIKI_DIR } from "@/lib/wiki/store/layout";
import { scratchDir } from "@/test/scratch-dir";
import { readMemberCards } from "./member-cards";
import { bindProjectCheckout } from "./project-checkouts";

/** A Feature map of one Feature, in the stored format. */
function featureMap(): string {
  return JSON.stringify({
    schemaVersion: 3,
    mapId: newFeatureId(),
    appScope: "A shop.",
    checkedScope: [],
    unknowns: [],
    featureDomains: [],
    features: [
      {
        featureId: newFeatureId(),
        name: "Check out",
        handsOverTo: [],
        userGoal: "Pay.",
        actor: "A shopper",
        expectedOutcome: "Paid.",
        boundary: "The basket.",
        nonGoals: [],
        domainId: null,
        evidence: [{ reference: { kind: "file", path: "package.json" }, capture: { state: "uncaptured" } }],
        pages: [],
        stateCharts: { applicability: "not-applicable", reason: "One step." },
      },
    ],
    retiredFeatures: [],
  });
}

/**
 * A real registry in a scratch home and real wiki dirs: what the Projects
 * screen may link to depends on which checkout a Project id resolves to.
 */
describe("readMemberCards", () => {
  let scratch: string;
  let work: string;

  beforeEach(async () => {
    scratch = await scratchDir("codewiki-member-cards-");
    const home = join(scratch, "home");
    work = join(scratch, "work");
    await mkdir(home);
    await mkdir(work);
    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);
    vi.stubEnv("CODEWIKI_TARGET", join(scratch, "no-such-project"));
    vi.stubEnv("CODEWIKI_WIKI_DIR", undefined);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(scratch, { recursive: true, force: true });
  });

  async function checkout(name: string, opts: { id?: boolean; map?: string } = {}): Promise<{ path: string; id: ProjectId | null }> {
    const path = join(work, name);
    await mkdir(join(path, WIKI_DIR), { recursive: true });
    if (opts.map !== undefined) await writeFile(join(path, WIKI_DIR, "feature-map.json"), opts.map, "utf8");
    let id: ProjectId | null = null;
    if (opts.id) {
      const minted = await establishProjectId(join(path, WIKI_DIR), { authority: "human", request: { kind: "init" } });
      if (minted.status !== "minted") throw new Error(`expected a mint, got ${minted.status}`);
      id = minted.id;
    }
    return { path, id };
  }

  /** Each path as a member resolves to the registry entry it was added as. */
  async function members(...paths: string[]): Promise<ResolvedMember[]> {
    const { projects } = await loadRegistry();
    return paths.map((path) => ({ identity: path, project: projects.find((project) => project.path === path) ?? null }));
  }

  it.each([1, 4, 8, 12])("scans the registry once per Search validation pass for %d members", async (n) => {
    const paths: string[] = [];
    for (let i = 0; i < n; i++) {
      const { path } = await checkout("project" + i, { id: true });
      await addProject({ path });
      paths.push(path);
    }
    const list = await members(...paths);
    const { searchWorkspace } = await import("./workspace-search");
    const registry = vi.spyOn(await import("@/lib/projects/registry"), "loadRegistry");
    const policy = vi.spyOn(await import("@/lib/wiki/placement/policy"), "readWikiProjectId");
    try {
      const result = await searchWorkspace(list, "find", {
        searches: { pages: async () => [], capabilities: async () => [], map: async () => ({ features: [], charts: [] }) },
      });
      expect(result.members.filter((member) => member.projectId)).toHaveLength(n);
      expect(registry).toHaveBeenCalledTimes(2);
      expect(policy.mock.calls.length).toBeLessThanOrEqual(4 * n);
    } finally {
      registry.mockRestore();
      policy.mockRestore();
    }
  });

  it("checks the binding again after Search, even when the directory and Project id did not change", async () => {
    const a = await checkout("alpha", { id: true });
    const b = join(work, "beta");
    await cp(a.path, b, { recursive: true });
    for (const path of [a.path, b]) await addProject({ path });
    await bindProjectCheckout(a.id!, a.path);
    const { searchWorkspace } = await import("./workspace-search");
    const result = await searchWorkspace(await members(a.path), "find", {
      searches: {
        pages: async () => {
          await bindProjectCheckout(a.id!, b);
          return [];
        },
      },
    });
    expect(result.members[0]).toMatchObject({ projectId: null, checkout: null, unopenable: expect.stringMatching(/changed/) });
  });

  it("links a member to its own wiki only where its Project id opens that checkout, and counts its Features", async () => {
    const own = await checkout("own", { id: true, map: featureMap() });
    const bare = await checkout("bare", { map: "{ not json" });
    const empty = await checkout("empty", { id: true });
    const copy = join(work, "copy");
    await cp(own.path, copy, { recursive: true });
    for (const path of [own.path, bare.path, empty.path, copy]) await addProject({ path });
    await bindProjectCheckout(own.id!, own.path);

    const cards = await readMemberCards(await members(own.path, bare.path, empty.path, copy, join(work, "gone")));
    const [ownCard, bareCard, emptyCard, copyCard, goneCard] = cards;

    expect(ownCard).toMatchObject({ wikiUrl: expect.stringContaining(`/p/${own.id}/wiki/features?checkout=`), wikiNote: null, map: "ok", features: 1 });
    // No Project id: no address, and the words say where one is set, never a write from here.
    expect(bareCard).toMatchObject({ wikiUrl: null, map: "unreadable", features: null });
    expect(bareCard!.wikiNote).toMatch(/no Project id.*project switcher/);
    // A map that cannot be read says why, for its repair: generation does not write over it.
    expect(bareCard!.mapProblem).toMatch(/feature-map\.json is not a Feature map: .*not valid JSON/);
    expect(emptyCard!.mapProblem).toBeNull();
    expect(ownCard!.mapProblem).toBeNull();
    // A wiki with no Feature map yet is still a member the reader can open.
    expect(emptyCard).toMatchObject({ wikiUrl: expect.stringContaining(`/p/${empty.id}/wiki/features?checkout=`), map: "none", features: null });
    // The copy holds the same id, bound to the original: a link by that id would open the original.
    expect(copyCard).toMatchObject({ wikiUrl: null, map: "ok", features: 1 });
    expect(copyCard!.wikiNote).toContain(own.path);
    // A member no longer registered is a gap, and the others are still read.
    expect(goneCard).toMatchObject({ gap: { kind: "not-registered" }, wikiUrl: null, wikiNote: null, map: null });
  });

  it("offers to create a Project id only where none is written, and names the repair where one cannot be used", async () => {
    const invalid = await checkout("invalid");
    await writeFile(join(invalid.path, WIKI_DIR, "policy.json"), JSON.stringify({ project: { id: "invalid" } }), "utf8");
    const corrupt = await checkout("corrupt");
    await writeFile(join(corrupt.path, WIKI_DIR, "policy.json"), "{ not json", "utf8");
    const absent = await checkout("absent");
    for (const path of [invalid.path, corrupt.path, absent.path]) await addProject({ path });

    const [invalidCard, corruptCard, absentCard] = await readMemberCards(await members(invalid.path, corrupt.path, absent.path));

    // The id is written but is not one: minting over it is refused, so the words say to repair it.
    expect(invalidCard!.wikiNote).toMatch(/Project id that is not one \("invalid"\).*Repair project\.id/);
    expect(invalidCard!.wikiNote).not.toMatch(/Create Project id/);
    expect(corruptCard!.wikiNote).toMatch(/policy\.json cannot be used .*Repair that file/);
    expect(corruptCard!.wikiNote).not.toMatch(/Create Project id/);
    expect(absentCard!.wikiNote).toMatch(/Create Project id/);
    for (const card of [invalidCard, corruptCard, absentCard]) expect(card!.wikiUrl).toBeNull();
  });

  it("names an invalid id it cannot quote by its type, and still reads every other member", async () => {
    // About 10 KB: an array nested 5,000 levels deep where the id should be.
    const deep = await checkout("deep");
    const nested = `${"[".repeat(5_000)}${"]".repeat(5_000)}`;
    await writeFile(join(deep.path, WIKI_DIR, "policy.json"), `{ "project": { "id": ${nested} } }`, "utf8");
    const long = await checkout("long");
    await writeFile(join(long.path, WIKI_DIR, "policy.json"), JSON.stringify({ project: { id: "x".repeat(5_000) } }), "utf8");
    const healthy = await checkout("healthy", { id: true, map: featureMap() });
    for (const path of [deep.path, long.path, healthy.path]) await addProject({ path });

    const [deepCard, longCard, healthyCard] = await readMemberCards(await members(deep.path, long.path, healthy.path));

    expect(deepCard!.wikiNote).toMatch(/Project id that is not one \(an array\).*Repair project\.id/);
    // A string is quoted only up to a bounded preview.
    expect(longCard!.wikiNote).toContain(`("${"x".repeat(40)}…")`);
    expect(longCard!.wikiNote!.length).toBeLessThan(400);
    expect(healthyCard).toMatchObject({ wikiUrl: expect.stringContaining(`/p/${healthy.id}/wiki/features?checkout=`), map: "ok", features: 1 });
  });

  it("names no checkout for an id several checkouts hold and none was chosen to serve", async () => {
    const first = await checkout("first", { id: true });
    const second = join(work, "second");
    await cp(first.path, second, { recursive: true });
    for (const path of [first.path, second]) await addProject({ path });

    const cards = await readMemberCards(await members(first.path, second));
    for (const card of cards) {
      expect(card.wikiUrl).toBeNull();
      expect(card.wikiNote).toMatch(/Several checkouts here hold its Project id/);
    }
  });
});
