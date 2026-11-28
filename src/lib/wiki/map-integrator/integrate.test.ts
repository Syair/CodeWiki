import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { hasMintedIdFormat, type PageId } from "@/lib/wiki/page/id-format";
import { newPageId } from "@/lib/wiki/page/id";
import { newFeatureDomainId, newFeatureId } from "@/lib/wiki/feature-map/id";
import { featureMapRevision, loadFeatureMap, readFeatureMap } from "@/lib/wiki/feature-map/load";
import { NO_FEATURE_MAP } from "@/lib/wiki/feature-map/revision";
import type { FeatureMap } from "@/lib/wiki/feature-map/schema";
import { featureMapPath } from "@/lib/wiki/store/layout";
import { holdWikiLock } from "@/test/hold-wiki-lock";
import { writePage } from "@/test/page-file";
import { scratchDir } from "@/test/scratch-dir";
import { stampingGit } from "@/test/stamping-git";
import { stateChartPage } from "@/test/state-chart-page";
import { draftOfMap, type DraftFeature, type FeatureMapDraft } from "./draft";
import { integrateFeatureMap, previewFeatureMapWrite, type MapWriteInput } from "./integrate";

const NOW = new Date("2026-11-18T09:30:00.000Z");
const LATER = new Date("2026-11-19T10:00:00.000Z");

const SOURCE: Record<string, string> = {
  "src/auth.ts": "export function login() { return 1; }\nexport function logout() { return 2; }\n",
  "src/search.ts": "export function searchWiki(query: string) { return query; }\n",
  "src/plan.ts": "export function runBatch() { return 0; }\n",
};

function feature(key: string, overrides: Partial<DraftFeature> = {}): DraftFeature {
  return {
    ref: { kind: "new", key },
    name: `Feature ${key}`,
    userGoal: `Goal of ${key}.`,
    actor: "A maintainer",
    expectedOutcome: `Outcome of ${key}.`,
    boundary: `Boundary of ${key}.`,
    nonGoals: [],
    domain: null,
    evidence: [{ kind: "symbol", path: "src/search.ts", symbol: "searchWiki" }],
    pages: [{ state: "pending", description: `A Page that explains ${key}.` }],
    stateCharts: { applicability: "undetermined", reason: "Not examined." },
    handsOverTo: [],
    verify: false,
    replaces: [],
    ...overrides,
  };
}

function firstDraft(): FeatureMapDraft {
  return {
    appScope: "A small app.",
    checkedScope: ["Everything under src."],
    unknowns: ["Whether there is a CLI."],
    featureDomains: [
      { ref: { kind: "new", key: "using" }, name: "Using the app", parent: null },
      { ref: { kind: "new", key: "finding" }, name: "Finding things", parent: { kind: "new", key: "using" } },
    ],
    features: [
      feature("search", { domain: { kind: "new", key: "finding" } }),
      feature("sign-in", {
        domain: { kind: "new", key: "using" },
        evidence: [
          { kind: "symbol", path: "src/auth.ts", symbol: "login" },
          { kind: "file", path: "src/auth.ts" },
        ],
      }),
    ],
    removedFeatures: [],
    removedFeatureDomains: [],
  };
}

describe("the Map integrator", () => {
  let root: string;
  let wikiDir: string;
  let git: ReturnType<typeof stampingGit>;
  let chartOwner: PageId;

  const write = (draft: unknown, baseRevision: string, extra: Partial<MapWriteInput> = {}) =>
    integrateFeatureMap({
      cwd: root,
      wikiDir,
      authority: "human",
      baseRevision,
      draft,
      git: git.git,
      now: () => NOW,
      ...extra,
    });

  /** Write the first map and return it with its revision. */
  async function seeded(): Promise<{ map: FeatureMap; revision: string }> {
    const result = await write(firstDraft(), NO_FEATURE_MAP);
    if (!result.ok) throw new Error(result.message);
    return { map: result.map, revision: result.revision };
  }

  const fileText = () => readFile(featureMapPath(wikiDir), "utf8");

  beforeEach(async () => {
    root = await scratchDir("codewiki-map-integrator-");
    wikiDir = join(root, ".codewiki");
    for (const [path, text] of Object.entries(SOURCE)) {
      await mkdir(join(root, "src"), { recursive: true });
      await writeFile(join(root, ...path.split("/")), text, "utf8");
    }
    chartOwner = newPageId();
    await writePage("sign-in", stateChartPage().replace("---\n", `---\nid: ${chartOwner}\n`), { wikiDir });
    git = stampingGit({ cwd: root, files: Object.keys(SOURCE), dirtyFiles: [] });
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  describe("creating a map", () => {
    it("writes a map the loader accepts, with every id minted and every Reference captured", async () => {
      const result = await write(firstDraft(), NO_FEATURE_MAP);

      expect(result).toMatchObject({ ok: true, changed: true, captured: 3, unverified: [] });
      if (!result.ok) return;
      const loaded = await loadFeatureMap(wikiDir);
      expect(loaded).toMatchObject({ status: "ok", storedVersion: 3 });
      if (loaded.status !== "ok") return;
      expect(loaded.map).toEqual(result.map);

      const { map } = result;
      for (const id of [
        map.mapId,
        ...map.featureDomains.map((domain) => domain.domainId),
        ...map.features.map((entry) => entry.featureId),
      ]) {
        expect(hasMintedIdFormat(id)).toBe(true);
      }
      expect(result.minted.features.search).toBe(map.features[0].featureId);
      expect(map.featureDomains[1].parentDomainId).toBe(result.minted.featureDomains.using);
      expect(map.features[0].domainId).toBe(result.minted.featureDomains.finding);
      for (const entry of map.features.flatMap((f) => f.evidence)) {
        expect(entry.capture).toMatchObject({
          state: "captured",
          snapshot: { commit: git.stamp, clean: true },
          capturedAt: NOW.toISOString(),
        });
      }
      expect(result.revision).toBe(featureMapRevision(await fileText()));
    });

    it("creates the wiki dir of a wiki that has none", async () => {
      await rm(wikiDir, { recursive: true, force: true });

      const result = await write(firstDraft(), NO_FEATURE_MAP);

      expect(result.ok).toBe(true);
      expect((await loadFeatureMap(wikiDir)).status).toBe("ok");
    });

    it("writes the file with LF line endings and a final newline", async () => {
      await seeded();
      const text = await fileText();
      expect(text.endsWith("}\n")).toBe(true);
      expect(text.includes("\r")).toBe(false);
    });
  });

  describe("the revision guard", () => {
    it("refuses the second of two writers that start from the same revision, and keeps the first one's map", async () => {
      const { map, revision } = await seeded();
      const first = draftOfMap(map);
      first.features[0].name = "Search, renamed by the first writer";
      const second = draftOfMap(map);
      second.features[0].name = "Search, renamed by the second writer";

      const winner = await write(first, revision);
      const loser = await write(second, revision);

      expect(winner.ok).toBe(true);
      expect(loser).toMatchObject({ ok: false, code: "revision-conflict", expected: revision });
      const onDisk = await loadFeatureMap(wikiDir);
      expect(onDisk.status === "ok" && onDisk.map.features[0].name).toBe("Search, renamed by the first writer");
    });

    it("lets exactly one of two concurrent writers through", async () => {
      const { map, revision } = await seeded();
      const drafts = ["A", "B"].map((name) => {
        const draft = draftOfMap(map);
        draft.features[0].name = `Search ${name}`;
        return draft;
      });

      const results = await Promise.all(drafts.map((draft) => write(draft, revision)));

      expect(results.filter((result) => result.ok)).toHaveLength(1);
      expect(results.find((result) => !result.ok)).toMatchObject({ code: "revision-conflict" });
    });

    it("refuses to create a map where one appeared, and to update one that is gone", async () => {
      const { map, revision } = await seeded();
      expect(await write(firstDraft(), NO_FEATURE_MAP)).toMatchObject({
        ok: false,
        code: "revision-conflict",
        found: revision,
      });

      await rm(featureMapPath(wikiDir));
      expect(await write(draftOfMap(map), revision)).toMatchObject({
        ok: false,
        code: "revision-conflict",
        found: NO_FEATURE_MAP,
      });
    });

    it("answers busy, and writes nothing, while another writer holds the wiki lock", async () => {
      const release = await holdWikiLock(wikiDir);
      try {
        const result = await integrateFeatureMap({
          cwd: root,
          wikiDir,
          authority: "human",
          baseRevision: NO_FEATURE_MAP,
          draft: firstDraft(),
          git: git.git,
          waitMs: 150,
        });
        expect(result).toMatchObject({ ok: false, code: "busy" });
      } finally {
        await release();
      }
      expect((await loadFeatureMap(wikiDir)).status).toBe("missing");
    });
  });

  describe("a file it cannot read", () => {
    it.each<[string, string, string]>([
      ["a corrupt map", '{"schemaVersion": 2, "mapId": ', "corrupt"],
      ["a map of a newer version", JSON.stringify({ schemaVersion: 99, future: true }), "unsupported-version"],
    ])("never overwrites %s, and names the state of the file", async (_name, text, state) => {
      await writeFile(featureMapPath(wikiDir), text, "utf8");

      for (const base of [NO_FEATURE_MAP, featureMapRevision(text)]) {
        const result = await write(firstDraft(), base);
        expect(result).toMatchObject({ ok: false, code: "map-unavailable", state });
        if (!result.ok) expect(result.message).toContain("never overwrites");
      }
      expect(await fileText()).toBe(text);
    });

    it("never replaces a path it cannot read as a file", async () => {
      await mkdir(featureMapPath(wikiDir));

      const result = await write(firstDraft(), NO_FEATURE_MAP);

      expect(result).toMatchObject({ ok: false, code: "map-unavailable", state: "unreadable" });
    });
  });

  describe("an interrupted write", () => {
    it("leaves the old file, whole, and no staging file beside it", async () => {
      const { map, revision } = await seeded();
      const before = await fileText();
      const draft = draftOfMap(map);
      draft.features[0].name = "A name that never lands";

      const { atomicReplace } = await import("@/lib/fs/atomic-file");
      const interrupted = write(draft, revision, {
        replace: (path, contents) =>
          atomicReplace(path, contents, {
            ops: {
              writeFile: (file, text, options) => writeFile(file, text, options),
              sync: async () => {},
              rename: async () => {
                throw Object.assign(new Error("power loss"), { code: "EIO" });
              },
              unlink: (file) => rm(file),
              randomId: () => "staging",
            },
          }),
      });

      await expect(interrupted).rejects.toThrow("power loss");
      expect(await fileText()).toBe(before);
      expect((await readdir(wikiDir)).filter((name) => name.includes("feature-map"))).toEqual(["feature-map.json"]);
    });
  });

  describe("identity", () => {
    it("refuses a new Feature or Feature domain that arrives with an id", async () => {
      const { map, revision } = await seeded();
      const draft = draftOfMap(map);
      const smuggled = newFeatureId();
      draft.features.push(feature("extra", { ref: { kind: "existing", featureId: smuggled } }));
      draft.featureDomains.push({
        ref: { kind: "existing", domainId: newFeatureDomainId() },
        name: "Smuggled",
        parent: null,
      });
      const before = await fileText();

      const result = await write(draft, revision);

      expect(result).toMatchObject({ ok: false, code: "invalid" });
      if (!result.ok && result.code === "invalid") {
        expect(result.problems.join("\n")).toContain(`${smuggled} is not a Feature of this map`);
        expect(result.problems.join("\n")).toContain("is not a Feature domain of this map");
      }
      expect(await fileText()).toBe(before);
    });

    it.each<[string, (draft: Record<string, unknown>) => void]>([
      ["a map id", (draft) => void (draft.mapId = "01M7GY2WATX7M1C31N8GYAN4CK")],
      [
        "a Feature id beside a new Feature",
        (draft) => void ((draft.features as Record<string, unknown>[])[0].featureId = newFeatureId()),
      ],
      [
        "a hash on a Reference",
        (draft) => {
          const first = (draft.features as { evidence: Record<string, unknown>[] }[])[0];
          first.evidence[0].body_hash = "0123456789abcdef";
        },
      ],
      [
        "a capture beside a Reference",
        (draft) => {
          const first = (draft.features as { evidence: unknown[] }[])[0];
          first.evidence[0] = {
            reference: { kind: "file", path: "src/auth.ts" },
            capture: {
              state: "captured",
              contentHash: "0123456789abcdef",
              snapshot: { commit: "0123456789ab", clean: true },
              capturedAt: NOW.toISOString(),
            },
          };
        },
      ],
      ["a schema version", (draft) => void (draft.schemaVersion = 2)],
    ])("refuses a draft that carries %s", async (_name, edit) => {
      const draft = JSON.parse(JSON.stringify(firstDraft()));
      edit(draft);

      const result = await write(draft, NO_FEATURE_MAP);

      expect(result).toMatchObject({ ok: false, code: "invalid" });
      expect((await loadFeatureMap(wikiDir)).status).toBe("missing");
    });

    it("keeps every id across a rename and a regroup", async () => {
      const { map, revision } = await seeded();
      const draft = draftOfMap(map);
      draft.features[0].name = "Find a Page";
      draft.features[0].domain = draft.features[1].domain;
      draft.featureDomains[0].name = "Working with the app";

      const result = await write(draft, revision, { now: () => LATER });

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.map.mapId).toBe(map.mapId);
      expect(result.map.features.map((f) => f.featureId)).toEqual(map.features.map((f) => f.featureId));
      expect(result.map.featureDomains.map((d) => d.domainId)).toEqual(map.featureDomains.map((d) => d.domainId));
      expect(result.map.features[0]).toMatchObject({ name: "Find a Page", domainId: map.features[1].domainId });
      // A rename is not a verification: the capture is the one taken before.
      expect(result.map.features[0].evidence).toEqual(map.features[0].evidence);
      expect(result.captured).toBe(0);
    });

    it("refuses a draft that leaves a Feature out without removing it", async () => {
      const { map, revision } = await seeded();
      const draft = draftOfMap(map);
      const [dropped] = draft.features.splice(1, 1);

      const result = await write(draft, revision);

      expect(result).toMatchObject({ ok: false, code: "invalid" });
      if (!result.ok && result.code === "invalid") {
        expect(result.problems.join("\n")).toContain(`${map.features[1].featureId} (${JSON.stringify(dropped.name)})`);
      }
    });

    it("retires a removed Feature, with the Features that replace it, and never reuses its id", async () => {
      const { map, revision } = await seeded();
      const draft = draftOfMap(map);
      const [split] = draft.features.splice(1, 1);
      const retiredId = map.features[1].featureId;
      draft.removedFeatures = [retiredId];
      draft.features.push(
        feature("sign-in-form", { evidence: [{ kind: "symbol", path: "src/auth.ts", symbol: "login" }], replaces: [retiredId] }),
        feature("sign-out", { evidence: [{ kind: "symbol", path: "src/auth.ts", symbol: "logout" }], replaces: [retiredId] }),
      );

      const result = await write(draft, revision);

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.map.retiredFeatures).toEqual([
        {
          featureId: retiredId,
          name: split.name,
          successors: [result.minted.features["sign-in-form"], result.minted.features["sign-out"]],
        },
      ]);

      const again = draftOfMap(result.map);
      again.features.push(feature("back", { ref: { kind: "existing", featureId: retiredId } }));
      const reuse = await write(again, result.revision);
      expect(reuse).toMatchObject({ ok: false, code: "invalid" });
      if (!reuse.ok && reuse.code === "invalid") expect(reuse.problems.join("\n")).toContain("An id is never reused");
    });
  });

  describe("links", () => {
    it("writes a link to a Page and to a State chart that exist", async () => {
      const { map, revision } = await seeded();
      const draft = draftOfMap(map);
      draft.features[1].pages = [{ state: "linked", pageId: chartOwner }];
      draft.features[1].stateCharts = {
        applicability: "applicable",
        reason: "Signing in has waiting and failure states.",
        links: [{ state: "linked", ownerPageId: chartOwner, chartId: "sign-in" }],
      };

      const result = await write(draft, revision);

      expect(result.ok).toBe(true);
    });

    it.each<[string, (draft: FeatureMapDraft, owner: PageId) => void, string]>([
      [
        "a Page no Page of the wiki holds",
        (draft) => void (draft.features[1].pages = [{ state: "linked", pageId: newPageId() }]),
        "no Page of this wiki has the id",
      ],
      [
        "a State chart whose owner Page does not exist",
        (draft) =>
          void (draft.features[1].stateCharts = {
            applicability: "applicable",
            reason: "It has states.",
            links: [{ state: "linked", ownerPageId: newPageId(), chartId: "sign-in" }],
          }),
        "no Page of this wiki has the id",
      ],
      [
        "a State chart its owner Page does not hold",
        (draft, owner) =>
          void (draft.features[1].stateCharts = {
            applicability: "applicable",
            reason: "It has states.",
            links: [{ state: "linked", ownerPageId: owner, chartId: "sign-out" }],
          }),
        'holds no State chart "sign-out" (it holds "sign-in")',
      ],
    ])("refuses a link to %s: it must be pending", async (_name, edit, message) => {
      const { map, revision } = await seeded();
      const draft = draftOfMap(map);
      edit(draft, chartOwner);
      const before = await fileText();

      const result = await write(draft, revision);

      expect(result).toMatchObject({ ok: false, code: "invalid" });
      if (!result.ok && result.code === "invalid") {
        expect(result.problems.join("\n")).toContain(message);
        expect(result.problems.join("\n")).toContain("must be `pending`");
      }
      expect(await fileText()).toBe(before);
    });

    it("carries a link the map already held when its target has since been deleted", async () => {
      const { map, revision } = await seeded();
      const linked = draftOfMap(map);
      linked.features[1].pages = [{ state: "linked", pageId: chartOwner }];
      const first = await write(linked, revision);
      if (!first.ok) throw new Error(first.message);
      await rm(join(wikiDir, "sign-in.mdx"));

      const draft = draftOfMap(first.map);
      draft.features[0].name = "Search, after the Page was deleted";
      const result = await write(draft, first.revision);

      expect(result.ok).toBe(true);
    });
  });

  describe("Map evidence", () => {
    it("refuses a write whose new Reference does not resolve, by name", async () => {
      const draft = firstDraft();
      draft.features[0].evidence = [{ kind: "symbol", path: "src/search.ts", symbol: "searchEverything" }];

      const result = await write(draft, NO_FEATURE_MAP);

      expect(result).toMatchObject({ ok: false, code: "evidence-refused" });
      if (!result.ok) expect(result.message).toContain("src/search.ts#searchEverything");
      expect((await loadFeatureMap(wikiDir)).status).toBe("missing");
    });

    it("captures the References a Feature gains and keeps every capture it held", async () => {
      const { map, revision } = await seeded();
      const draft = draftOfMap(map);
      draft.features[0].evidence.push({ kind: "symbol", path: "src/plan.ts", symbol: "runBatch" });

      const result = await write(draft, revision, { now: () => LATER });

      expect(result).toMatchObject({ ok: true, captured: 1 });
      if (!result.ok) return;
      expect(result.map.features[0].evidence[0]).toEqual(map.features[0].evidence[0]);
      expect(result.map.features[0].evidence[1].capture).toMatchObject({ capturedAt: LATER.toISOString() });
      expect(result.map.features[1]).toEqual(map.features[1]);
    });

    it("captures a verified Feature again and leaves every other Feature's evidence as it was", async () => {
      const { map, revision } = await seeded();
      await writeFile(join(root, "src", "search.ts"), "export function searchWiki(q: string) { return q.trim(); }\n", "utf8");
      const draft = draftOfMap(map);
      draft.features[0].verify = true;

      const result = await write(draft, revision, { now: () => LATER });

      expect(result).toMatchObject({ ok: true, captured: 1, unverified: [] });
      if (!result.ok) return;
      const [searched, signIn] = result.map.features;
      expect(searched.evidence[0].capture).toMatchObject({ state: "captured", capturedAt: LATER.toISOString() });
      expect(searched.evidence[0].capture).not.toEqual(map.features[0].evidence[0].capture);
      expect(signIn.evidence).toEqual(map.features[1].evidence);
    });

    it("keeps a Reference a verified Feature held and can no longer capture, and says why", async () => {
      const { map, revision } = await seeded();
      await writeFile(join(root, "src", "search.ts"), "export function find(q: string) { return q; }\n", "utf8");
      const draft = draftOfMap(map);
      draft.features[0].verify = true;

      const result = await write(draft, revision, { now: () => LATER });

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const reason = `src/search.ts#searchWiki: symbol does not resolve. Not captured at ${git.stamp}.`;
      expect(result.map.features[0].evidence[0]).toEqual({
        reference: { kind: "symbol", path: "src/search.ts", symbol: "searchWiki" },
        capture: { state: "uncaptured", reason },
      });
      expect(result.unverified).toEqual([
        {
          featureId: map.features[0].featureId,
          reference: { kind: "symbol", path: "src/search.ts", symbol: "searchWiki" },
          reason,
        },
      ]);
    });

    it("refuses to capture where HEAD names no commit", async () => {
      const { createFakeGit } = await import("@/test/fake-git");

      const result = await write(firstDraft(), NO_FEATURE_MAP, { git: createFakeGit({}) });

      expect(result).toMatchObject({ ok: false, code: "source-unavailable" });
    });

    it("refuses when HEAD moves while the evidence is read", async () => {
      let asked = 0;
      const moving = {
        ...git.git,
        headFullSha: async (cwd: string) => {
          asked += 1;
          const head = await git.git.headFullSha(cwd);
          return asked > 1 && head.ok ? { ...head, value: head.value.replace(/^./, (c) => (c === "0" ? "1" : "0")) } : head;
        },
      };

      const result = await write(firstDraft(), NO_FEATURE_MAP, { git: moving });

      expect(result).toMatchObject({ ok: false, code: "source-unavailable" });
      if (!result.ok) expect(result.message).toContain("HEAD moved");
      expect((await loadFeatureMap(wikiDir)).status).toBe("missing");
    });
  });

  describe("a map that already reads as the draft", () => {
    it("is not written again: the file keeps its bytes and its revision", async () => {
      const { map, revision } = await seeded();
      const before = await fileText();

      const result = await write(draftOfMap(map), revision, { now: () => LATER });

      expect(result).toMatchObject({ ok: true, changed: false, revision, captured: 0 });
      expect(await fileText()).toBe(before);
    });
  });

  describe("a map of an older schema version", () => {
    async function writeVersion1(): Promise<{ text: string; map: FeatureMap }> {
      const { map } = await seeded();
      const v1 = JSON.parse(JSON.stringify(map));
      v1.schemaVersion = 1;
      delete v1.retiredFeatures;
      for (const entry of v1.features.flatMap((f: FeatureMap["features"][number]) => f.evidence)) {
        entry.capture = { state: "uncaptured" };
      }
      const text = `${JSON.stringify(v1, null, 2)}\n`;
      await writeFile(featureMapPath(wikiDir), text, "utf8");
      return { text, map };
    }

    it("is left as it is by a read and by a refused write", async () => {
      const { text } = await writeVersion1();

      const read = await readFeatureMap(wikiDir);
      const refused = await write(firstDraft(), NO_FEATURE_MAP);

      expect(read.load).toMatchObject({ status: "ok", storedVersion: 1 });
      expect(refused.ok).toBe(false);
      expect(await fileText()).toBe(text);
    });

    it("is migrated by an explicit write, keeping every id and capturing nothing it was not asked to", async () => {
      const { text, map } = await writeVersion1();
      const read = await readFeatureMap(wikiDir);
      if (read.load.status !== "ok") throw new Error("expected a readable version 1 map");

      const result = await write(draftOfMap(read.load.map), featureMapRevision(text));

      expect(result).toMatchObject({ ok: true, changed: true, captured: 0 });
      const after = await loadFeatureMap(wikiDir);
      expect(after).toMatchObject({ status: "ok", storedVersion: 3 });
      if (after.status !== "ok") return;
      expect(after.map.features.map((f) => f.featureId)).toEqual(map.features.map((f) => f.featureId));
      expect(after.map.features.flatMap((f) => f.evidence).every((e) => e.capture.state === "uncaptured")).toBe(true);
    });
  });

  describe("authority", () => {
    it("refuses an Unattended run, and writes nothing", async () => {
      const result = await write(firstDraft(), NO_FEATURE_MAP, { authority: "unattended" });

      expect(result).toMatchObject({ ok: false, code: "forbidden" });
      expect((await loadFeatureMap(wikiDir)).status).toBe("missing");
    });

    it("writes for the Agent that changed the code", async () => {
      expect((await write(firstDraft(), NO_FEATURE_MAP, { authority: "direct" })).ok).toBe(true);
    });
  });

  describe("a preview", () => {
    it("returns the map a write would leave, and writes nothing", async () => {
      const preview = await previewFeatureMapWrite({
        cwd: root,
        wikiDir,
        authority: "human",
        baseRevision: NO_FEATURE_MAP,
        draft: firstDraft(),
        git: git.git,
        now: () => NOW,
      });

      expect(preview).toMatchObject({ ok: true, captured: 3 });
      if (preview.ok) expect(preview.map.features.map((f) => f.name)).toEqual(["Feature search", "Feature sign-in"]);
      expect((await loadFeatureMap(wikiDir)).status).toBe("missing");
    });

    it("refuses what the write would refuse", async () => {
      const { revision } = await seeded();

      const preview = await previewFeatureMapWrite({
        cwd: root,
        wikiDir,
        authority: "human",
        baseRevision: NO_FEATURE_MAP,
        draft: firstDraft(),
        git: git.git,
      });

      expect(preview).toMatchObject({ ok: false, code: "revision-conflict", found: revision });
    });
  });
});
