import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { sourceFingerprint } from "@/lib/code/hash";
import { isRunInFlight } from "@/lib/runs/run-model";
import { hasMintedIdFormat } from "@/lib/wiki/page/id-format";
import { newPageId } from "@/lib/wiki/page/id";
import { loadFeatureMap } from "@/lib/wiki/feature-map/load";
import type { FeatureMap } from "@/lib/wiki/feature-map/schema";
import { featureMapPath } from "@/lib/wiki/store/layout";
import { createFakeAgent } from "@/test/agents";
import { writePage } from "@/test/page-file";
import { scratchDir } from "@/test/scratch-dir";
import { stampingGit } from "@/test/stamping-git";
import { stateChartPage } from "@/test/state-chart-page";
import {
  approveMapProposal,
  cancelMapRun,
  checkMapRunStart,
  clearMapRuns,
  discardMapProposal,
  getMapRun,
  startMapRun,
  type MapRunInput,
  type MapRunSnapshot,
} from "./map-run";
import { addedItem, featureItem } from "@/lib/wiki/map-integrator/diff";
import { BUDGET_REASON, STATE_CHART_BUDGET, type MapProposal } from "./proposal";

const SOURCE: Record<string, string> = {
  "README.md": "# Small app\n\nSign in, then search the wiki.\n",
  "package.json": JSON.stringify({ name: "small-app", scripts: { dev: "next dev" } }),
  "src/auth.ts": "export function login() { return 1; }\nexport function logout() { return 2; }\n",
  "src/search.ts": "export function searchWiki(query: string) { return query; }\n",
  "src/plan.ts": "export function runBatch() { return 0; }\n",
  "src/app/search/page.tsx": "export default function Page() { return null; }\n",
};

const TRANSITION_SOURCE = 'export function searchWiki() {\n  location.assign("https://pay.example/checkout");\n}\n';

type ProposedFeature = MapProposal["features"][number];

function proposed(key: string, overrides: Partial<ProposedFeature> = {}): ProposedFeature {
  return {
    key,
    name: `Feature ${key}`,
    userGoal: `Goal of ${key}.`,
    actor: "A reader",
    expectedOutcome: `Outcome of ${key}.`,
    boundary: `Boundary of ${key}.`,
    nonGoals: [],
    domain: "using",
    evidence: [{ path: "src/search.ts", symbol: "searchWiki" }],
    pages: [],
    pagesToWrite: [`A Page that explains ${key}.`],
    stateChart: { applicability: "not-applicable", reason: "A single read with no states." },
    ...overrides,
  };
}

function proposal(overrides: Partial<MapProposal> = {}): MapProposal {
  return {
    appScope: "A small app with a sign-in and a search.",
    checkedScope: ["Everything under src."],
    unknowns: ["Whether there is a CLI."],
    domains: [{ key: "using", name: "Using the app", parent: null }],
    features: [
      proposed("search"),
      proposed("sign-in", {
        evidence: [{ path: "src/auth.ts", symbol: "login" }, { path: "src/auth.ts" }],
        stateChart: {
          applicability: "applicable",
          reason: "The visitor waits while credentials are checked.",
          toWrite: ["Signing in, from the form to a session."],
        },
      }),
    ],
    judgments: [],
    ...overrides,
  };
}

const answer = (value: unknown) => "```json\n" + JSON.stringify(value, null, 2) + "\n```\n";

describe("the Feature map generation run", () => {
  let root: string;
  let wikiDir: string;
  let git: ReturnType<typeof stampingGit>;

  const input = (agent: MapRunInput["agent"], overrides: Partial<MapRunInput> = {}): MapRunInput => ({
    cwd: root,
    wikiDir,
    agent,
    authority: "human",
    trigger: "bootstrap",
    git: git.git,
    sleep: async () => {},
    ...overrides,
  });

  /** Start a run and wait until it rests. */
  async function run(agent: MapRunInput["agent"], overrides: Partial<MapRunInput> = {}): Promise<MapRunSnapshot> {
    const started = startMapRun(input(agent, overrides));
    expect(started.ok).toBe(true);
    return settled();
  }

  async function settled(): Promise<MapRunSnapshot> {
    for (let i = 0; i < 400; i++) {
      const snapshot = getMapRun(root);
      if (snapshot && !isRunInFlight(snapshot.phase)) return snapshot;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error("the run did not settle");
  }

  const approve = (snapshot: MapRunSnapshot, excluded: string[] = []) =>
    approveMapProposal({
      cwd: root,
      wikiDir,
      authority: "human",
      runId: snapshot.id,
      excluded,
      git: git.git,
    });

  const mapFile = () => readFile(featureMapPath(wikiDir), "utf8");
  const mapFileOrNull = () => mapFile().catch(() => null);
  const pageFiles = async () =>
    (await readdir(wikiDir).catch(() => [] as string[])).filter((file) => file.endsWith(".mdx"));
  const loaded = async (): Promise<FeatureMap> => {
    const load = await loadFeatureMap(wikiDir);
    if (load.status !== "ok") throw new Error(load.status);
    return load.map;
  };

  /** A wiki with one Page, which holds the State chart `sign-in`. */
  async function withPage(): Promise<string> {
    const id = newPageId();
    await writePage("sign-in", stateChartPage().replace("---\n", `---\nid: ${id}\n`), { wikiDir });
    return id;
  }

  beforeEach(async () => {
    root = await scratchDir("codewiki-map-run-");
    wikiDir = join(root, ".codewiki");
    await mkdir(wikiDir, { recursive: true });
    for (const [path, text] of Object.entries(SOURCE)) {
      const file = join(root, ...path.split("/"));
      await mkdir(join(file, ".."), { recursive: true });
      await writeFile(file, text, "utf8");
    }
    git = stampingGit({ cwd: root, files: Object.keys(SOURCE), dirtyFiles: [] });
  });

  afterEach(async () => {
    clearMapRuns(root);
    await rm(root, { recursive: true, force: true });
  });

  describe("bootstrap, on a wiki with no Pages", () => {
    it("flags near matches for review and keeps homonyms in distinct domains and their Hand-overs", async () => {
      const search = proposed("search", { name: "Search" });
      const snapshot = await run(createFakeAgent({ respond: answer(proposal({
        domains: [...proposal().domains, { key: "admin", name: "Admin", parent: null }],
        features: [
          { ...search, handsOverTo: [{ feature: "admin-search" }] },
          { ...search, key: "admin-search", domain: "admin" },
          { ...search, key: "lookup", name: "Look up records" },
        ],
      })) }));
      expect(snapshot.phase).toBe("complete");
      expect(snapshot.proposal?.similar?.map((pair) => pair.item)).toEqual(expect.arrayContaining(["new:admin-search", "new:lookup"]));
      expect(await approve(snapshot)).toMatchObject({ ok: false, code: "invalid", message: expect.stringMatching(/similar/i) });
      expect(await mapFileOrNull()).toBeNull();
      expect(getMapRun(root)?.id).toBe(snapshot.id);
      expect(await approveMapProposal({
        cwd: root, wikiDir, authority: "human", runId: snapshot.id, seenRevision: snapshot.baseRevision!,
        reviewedSimilar: true, git: git.git,
      })).toMatchObject({ ok: true });
      const map = await loaded();
      expect(map.features[0]!.handsOverTo).toEqual([{ featureId: map.features[1]!.featureId }]);
      expect(map.features[0]!.domainId).not.toBe(map.features[1]!.domainId);
    });

    it("can drop one side of a near match without acknowledging a pair that no longer exists", async () => {
      const search = proposed("search", { name: "Search" });
      const snapshot = await run(createFakeAgent({ respond: answer(proposal({
        features: [search, { ...search, key: "lookup", name: "Find records" }],
      })) }));
      expect(snapshot.proposal?.similar).toHaveLength(1);
      expect(await approve(snapshot, ["new:search"])).toMatchObject({ ok: true });
      expect((await loaded()).features.map((f) => f.name)).toEqual(["Find records"]);
    });

    it("returns both keys in validation feedback for equivalent names and goals", async () => {
      const item = proposed("search", { name: "Search Wiki" });
      const agent = createFakeAgent({ respond: answer(proposal({
        features: [item, { ...item, key: "lookup", name: " Ｓearch   WIKI " }],
      })) });
      const snapshot = await run(agent);
      expect(snapshot).toMatchObject({ phase: "error", failedStep: "proposing" });
      expect(agent.calls[1]?.prompt).toMatch(/lookup.*search/);
      expect(await mapFileOrNull()).toBeNull();
    });

    it("audit: different proposal keys cannot publish two identical Features in one batch", async () => {
      const item = proposed("search", { name: "Search" });
      const both = proposal({ features: [item, { ...item, key: "lookup" }] });
      const snapshot = await run(createFakeAgent({ respond: answer(both) }));
      if (snapshot.phase === "error") {
        expect(snapshot.failedStep).toBe("proposing");
        expect(await mapFileOrNull()).toBeNull();
        return;
      }
      expect(snapshot.phase).toBe("complete");
      const result = await approveMapProposal({
        cwd: root, wikiDir, authority: "human", runId: snapshot.id,
        seenRevision: snapshot.baseRevision!, excluded: [], git: git.git,
      });
      if (!result.ok) {
        expect(await mapFileOrNull()).toBeNull();
        return;
      }
      const map = await loaded();
      const matching = map.features.filter(feature => feature.name === "Search");
      expect(matching.map(feature => feature.featureId)).toHaveLength(1);
    });

    it("proposes a map, writes it on approval, and creates no Page", async () => {
      const agent = createFakeAgent({ respond: answer(proposal()) });
      const snapshot = await run(agent);

      expect(snapshot).toMatchObject({ phase: "complete", step: "review", trigger: "bootstrap" });
      expect(snapshot.proposal?.addedFeatures).toEqual(["search", "sign-in"]);
      // The run rests at the review: nothing is on disk yet.
      expect(await mapFileOrNull()).toBeNull();

      const result = await approve(snapshot);
      expect(result).toMatchObject({ ok: true, changed: true });
      const map = await loaded();
      expect(map.features.map((feature) => feature.name)).toEqual(["Feature search", "Feature sign-in"]);
      expect(map.appScope).toBe("A small app with a sign-in and a search.");
      expect(await pageFiles()).toEqual([]);
      // The proposal is consumed.
      expect(getMapRun(root)).toBeNull();
    });

    it("writes each Feature with its evidence captured, no Page, and pending links", async () => {
      const snapshot = await run(createFakeAgent({ respond: answer(proposal()) }));
      await approve(snapshot);
      const [search, signIn] = (await loaded()).features;

      expect(search.pages).toEqual([{ state: "pending", description: "A Page that explains search." }]);
      expect(search.evidence).toMatchObject([{ capture: { state: "captured" } }]);
      expect(signIn.evidence.map((entry) => entry.capture.state)).toEqual(["captured", "captured"]);
      expect(signIn.stateCharts).toEqual({
        applicability: "applicable",
        reason: "The visitor waits while credentials are checked.",
        links: [{ state: "pending", description: "Signing in, from the form to a session." }],
      });
    });

    it("reviews only active Unknowns, retains reasons and keeps closed questions out of later prompts", async () => {
      const unknowns = ["Is mobile supported?", "Which phones are supported?", "Do invoices expire?"];
      const snapshot = await run(createFakeAgent({ respond: answer(proposal({ unknowns })) }));
      const decide = (reviews: import("../feature-map/unknowns").UnknownReview[]) => approveMapProposal({
        cwd: root, wikiDir, authority: "human", runId: snapshot.id, seenRevision: snapshot.baseRevision!,
        git: git.git, unknownReviews: reviews,
      });
      const merge = { question: unknowns[0]!, action: "merge" as const, into: unknowns[1]!, reason: "One mobile policy." };
      const resolve = { question: unknowns[2]!, action: "resolve" as const, reason: "Invoices expire after 30 days." };
      for (const invalid of [
        [{ ...resolve, reason: " " }], [{ ...resolve, question: "Not reviewed" }], [resolve, resolve],
        [{ ...merge, into: "Not reviewed" }], [merge, { ...resolve, question: merge.into }],
      ]) {
        expect(await decide(invalid)).toMatchObject({ ok: false, code: "invalid" });
        expect(await mapFileOrNull()).toBeNull();
        expect(getMapRun(root)?.id).toBe(snapshot.id);
      }
      expect(await decide([merge, resolve])).toMatchObject({ ok: true });
      const held = await loaded();
      expect(held.unknowns).toContain(merge.into);
      expect(held.unknowns).not.toContain(merge.question);
      expect(held.unknowns).not.toContain(resolve.question);
      expect(held.unknownReviews).toEqual([merge, resolve]);
      const again = createFakeAgent({ respond: answer(proposal({
        features: [], domains: [], unknowns: [merge.question.toUpperCase(), resolve.question, "Is delivery included?"],
      })) });
      const next = await run(again);
      expect(again.calls[0].prompt).toContain(merge.into);
      expect(again.calls[0].prompt).not.toContain(merge.question);
      expect(again.calls[0].prompt).not.toContain(resolve.question);
      expect(again.calls[0].prompt).not.toContain(resolve.reason);
      expect(await approve(next)).toMatchObject({ ok: true });
      const after = await loaded();
      expect(after.unknowns).toEqual([...held.unknowns, "Is delivery included?"]);
      expect(after.unknownReviews).toEqual(held.unknownReviews);
      expect(after.features).toEqual(held.features);
    });

    it("records what CodeWiki examined as the checked scope, and its limits as unknowns", async () => {
      const snapshot = await run(createFakeAgent({ respond: answer(proposal()) }));
      await approve(snapshot);
      const map = await loaded();

      expect(map.checkedScope).toContain("README.md");
      expect(map.checkedScope).toContain("Everything under src.");
      expect(map.unknowns).toContain("Whether there is a CLI.");
    });

    it("runs again on a wiki that has a map and still no Pages, and names what the map holds", async () => {
      await approve(await run(createFakeAgent({ respond: answer(proposal()) })));
      const before = await loaded();

      const again = createFakeAgent({
        respond: answer(
          proposal({
            domains: [],
            features: [
              proposed("planning", {
                domain: before.featureDomains[0].domainId,
                evidence: [{ path: "src/plan.ts", symbol: "runBatch" }],
              }),
            ],
          }),
        ),
      });
      const snapshot = await run(again);
      expect(snapshot).toMatchObject({ phase: "complete", trigger: "bootstrap" });
      // The brief shows the Features the map holds, by id, so they are not proposed again.
      expect(again.calls[0].prompt).toContain(before.features[0].featureId);
      expect(again.calls[0].prompt).toContain("The wiki already has a Feature map.");

      expect(await approve(snapshot)).toMatchObject({ ok: true, changed: true });
      const after = await loaded();
      expect(after.features.map((feature) => feature.featureId).slice(0, 2)).toEqual(
        before.features.map((feature) => feature.featureId),
      );
      expect(after.features).toHaveLength(3);
      expect(after.features[2].domainId).toBe(before.featureDomains[0].domainId);
      // The app scope the map already had is kept.
      expect(after.appScope).toBe(before.appScope);
      expect(await pageFiles()).toEqual([]);
    });

    it("is refused for Discovery: a wiki with no Pages has only the bootstrap path", async () => {
      expect(await checkMapRunStart({ wikiDir, authority: "human", trigger: "discovery" })).toMatchObject({
        ok: false,
        code: "wrong-path",
      });
      const agent = createFakeAgent({ respond: answer(proposal()) });
      const snapshot = await run(agent, { trigger: "discovery" });
      expect(snapshot).toMatchObject({ phase: "error", failedStep: "collecting" });
      expect(agent.calls).toHaveLength(0);
    });
  });

  describe("what never reaches the file", () => {
    it("refuses an answer that carries an id or a hash, and writes nothing", async () => {
      const smuggled = proposal();
      Object.assign(smuggled.features[0], { featureId: "01JAGENTMADETHISUP0000000000" });
      Object.assign(smuggled.features[0].evidence[0], { contentHash: "sha256:feedface" });
      Object.assign(smuggled, { mapId: "01JAGENTMADETHISUP0000000001" });
      const agent = createFakeAgent({ respond: answer(smuggled) });

      const snapshot = await run(agent);
      expect(snapshot).toMatchObject({ phase: "error", failedStep: "proposing", proposal: null });
      expect(snapshot.error).toContain("Unrecognized key");
      // The retry was spent, and counted.
      expect(agent.calls).toHaveLength(2);
      expect(snapshot.usage.calls).toBe(2);
      expect(await mapFileOrNull()).toBeNull();
    });

    it("mints every id itself: no key of the answer is an id of the map", async () => {
      await approve(await run(createFakeAgent({ respond: answer(proposal()) })));
      const source = await mapFile();
      const map = await loaded();

      for (const id of [
        map.mapId,
        ...map.featureDomains.map((domain) => domain.domainId),
        ...map.features.map((feature) => feature.featureId),
      ]) {
        expect(hasMintedIdFormat(id)).toBe(true);
      }
      for (const key of ['"search"', '"sign-in"', '"using"']) expect(source).not.toContain(key);
    });

    it("drops a Reference that does not resolve, and a Feature left with none", async () => {
      const snapshot = await run(
        createFakeAgent({
          respond: answer(
            proposal({
              features: [
                proposed("search", {
                  evidence: [
                    { path: "src/search.ts", symbol: "searchWiki" },
                    { path: "src/search.ts", symbol: "noSuchSymbol" },
                  ],
                }),
                proposed("ghost", { evidence: [{ path: "src/nowhere.ts", symbol: "nothing" }] }),
              ],
            }),
          ),
        }),
      );

      expect(snapshot.proposal).toMatchObject({
        addedFeatures: ["search"],
        droppedReferences: [
          { feature: "Feature search", reference: "src/search.ts#noSuchSymbol" },
          { feature: "Feature ghost", reference: "src/nowhere.ts#nothing" },
        ],
        droppedFeatures: [{ key: "ghost", name: "Feature ghost" }],
      });
      await approve(snapshot);
      const map = await loaded();
      expect(map.features.map((feature) => feature.name)).toEqual(["Feature search"]);
      expect(map.features[0].evidence).toHaveLength(1);
    });
  });

  describe("the State chart budget", () => {
    it("keeps the first three charts to write, and leaves the rest undetermined with the budget as the reason", async () => {
      const wanting = (key: string) =>
        proposed(key, {
          stateChart: { applicability: "applicable", reason: "It has states.", toWrite: [`The states of ${key}.`] },
        });
      const snapshot = await run(
        createFakeAgent({
          respond: answer(proposal({ features: ["a", "b", "c", "d", "e"].map(wanting) })),
        }),
      );

      expect(snapshot.proposal?.chartBudget).toEqual({
        limit: STATE_CHART_BUDGET,
        proposed: 3,
        deferred: ["Feature d", "Feature e"],
      });
      await approve(snapshot);
      const charts = (await loaded()).features.map((feature) => feature.stateCharts);
      expect(charts.slice(0, 3).map((chart) => chart.applicability)).toEqual(["applicable", "applicable", "applicable"]);
      expect(charts.slice(3)).toEqual([
        { applicability: "undetermined", reason: BUDGET_REASON },
        { applicability: "undetermined", reason: BUDGET_REASON },
      ]);
    });
  });

  describe("cancel, failure and review", () => {
    it("leaves no map when the run is cancelled before approval", async () => {
      let release: () => void = () => {};
      const held = new Promise<void>((resolve) => (release = resolve));
      const agent = createFakeAgent({ respond: answer(proposal()) });
      const invoke = agent.invoke.bind(agent);
      agent.invoke = async (prompt, opts) => {
        await held;
        return invoke(prompt, opts);
      };

      expect(startMapRun(input(agent)).ok).toBe(true);
      expect(cancelMapRun(root)).toMatchObject({ phase: "cancelling" });
      release();
      const snapshot = await settled();

      expect(snapshot).toMatchObject({ phase: "cancelled", proposal: null });
      expect(await mapFileOrNull()).toBeNull();
      expect(await approve(snapshot)).toMatchObject({ ok: false, code: "no-proposal" });
      expect(await mapFileOrNull()).toBeNull();
    });

    it("leaves an existing map byte-identical when the proposal is discarded", async () => {
      await approve(await run(createFakeAgent({ respond: answer(proposal()) })));
      const before = await mapFile();

      const snapshot = await run(
        createFakeAgent({
          respond: answer(
            proposal({
              domains: [],
              features: [proposed("planning", { domain: null, evidence: [{ path: "src/plan.ts", symbol: "runBatch" }] })],
            }),
          ),
        }),
      );
      expect(snapshot.proposal?.addedFeatures).toEqual(["planning"]);
      expect(discardMapProposal(root, snapshot.id)).toBe(true);

      expect(getMapRun(root)).toBeNull();
      expect(await mapFile()).toBe(before);
    });

    it("names the step a failed run stopped in, and starts again", async () => {
      const failed = await run(createFakeAgent({ respond: { code: 1, stderr: "boom" } }));
      expect(failed).toMatchObject({ phase: "error", failedStep: "proposing" });
      expect(failed.usage.calls).toBe(1);

      const again = await run(createFakeAgent({ respond: answer(proposal()) }));
      expect(again).toMatchObject({ phase: "complete", step: "review" });
      expect(again.failedStep).toBeUndefined();
    });

    it("records what started the run and what it spent", async () => {
      const snapshot = await run(createFakeAgent({ respond: answer(proposal()) }));
      expect(snapshot.trigger).toBe("bootstrap");
      expect(snapshot.usage).toMatchObject({ calls: 1 });
      expect(snapshot.usage.promptTokens).toBeGreaterThan(0);
      expect(snapshot.usage.outputTokens).toBeGreaterThan(0);
    });

    it("leaves out the Features a reviewer declines, and a Feature domain that is then empty", async () => {
      const snapshot = await run(
        createFakeAgent({
          respond: answer(
            proposal({
              domains: [
                { key: "using", name: "Using the app", parent: null },
                { key: "finding", name: "Finding things", parent: null },
              ],
              features: [proposed("search", { domain: "finding" }), proposed("sign-in")],
            }),
          ),
        }),
      );

      expect(await approve(snapshot, [addedItem("search")])).toMatchObject({ ok: true });
      const map = await loaded();
      expect(map.features.map((feature) => feature.name)).toEqual(["Feature sign-in"]);
      expect(map.featureDomains.map((domain) => domain.name)).toEqual(["Using the app"]);
    });

    it("refuses an approval that names another run", async () => {
      const snapshot = await run(createFakeAgent({ respond: answer(proposal()) }));
      const refused = await approveMapProposal({
        cwd: root,
        wikiDir,
        authority: "human",
        runId: "feature-map-generation-0-0",
        git: git.git,
      });
      expect(refused).toMatchObject({ ok: false, code: "no-proposal" });
      expect(await mapFileOrNull()).toBeNull();
      // The proposal the reviewer did see is still there.
      expect(getMapRun(root)?.id).toBe(snapshot.id);
    });

    it("refuses to write over a map that changed since the proposal was built, and keeps the proposal", async () => {
      const first = await run(createFakeAgent({ respond: answer(proposal()) }));
      await approve(first);
      const stale = await run(
        createFakeAgent({
          respond: answer(
            proposal({
              domains: [],
              features: [proposed("planning", { domain: null, evidence: [{ path: "src/plan.ts", symbol: "runBatch" }] })],
            }),
          ),
        }),
      );
      // Another write lands while the proposal waits.
      const map = await loaded();
      await writeFile(featureMapPath(wikiDir), (await mapFile()).replace(map.appScope, "Another scope."), "utf8");
      const changed = await mapFile();

      expect(await approve(stale)).toMatchObject({ ok: false, code: "revision-conflict" });
      expect(await mapFile()).toBe(changed);
      expect(getMapRun(root)?.id).toBe(stale.id);
    });

    it("refuses an approval that names a map revision the proposal was not reviewed against", async () => {
      const snapshot = await run(createFakeAgent({ respond: answer(proposal()) }));

      const refused = await approveMapProposal({
        cwd: root,
        wikiDir,
        authority: "human",
        runId: snapshot.id,
        seenRevision: "sha256:another",
        git: git.git,
      });

      expect(refused).toMatchObject({ ok: false, code: "revision-conflict" });
      expect(await mapFileOrNull()).toBeNull();
      // Naming the revision the review showed writes it.
      expect(
        await approveMapProposal({
          cwd: root,
          wikiDir,
          authority: "human",
          runId: snapshot.id,
          seenRevision: snapshot.baseRevision ?? undefined,
          git: git.git,
        }),
      ).toMatchObject({ ok: true, changed: true });
    });

    it("refuses to start over a map it cannot read, and leaves the file as it is", async () => {
      await writeFile(featureMapPath(wikiDir), "{ not json", "utf8");

      expect(await checkMapRunStart({ wikiDir, authority: "human", trigger: "bootstrap" })).toMatchObject({
        ok: false,
        code: "map-unavailable",
      });
      const agent = createFakeAgent({ respond: answer(proposal()) });
      const snapshot = await run(agent);
      expect(snapshot).toMatchObject({ phase: "error", failedStep: "collecting" });
      expect(agent.calls).toHaveLength(0);
      expect(await mapFile()).toBe("{ not json");
    });

    it("refuses an Unattended run", async () => {
      expect(await checkMapRunStart({ wikiDir, authority: "unattended", trigger: "bootstrap" })).toMatchObject({
        ok: false,
        code: "forbidden",
      });
    });
  });

  describe("Discovery, on a wiki that has Pages", () => {
    it("is refused for bootstrap: Pages are evidence, and only Discovery reads them", async () => {
      await withPage();
      expect(await checkMapRunStart({ wikiDir, authority: "human", trigger: "bootstrap" })).toMatchObject({
        ok: false,
        code: "wrong-path",
      });
    });

    it("generates a missing map with the Pages as evidence, and creates no placeholder Page", async () => {
      const pageId = await withPage();
      const agent = createFakeAgent({
        respond: answer(
          proposal({
            features: [
              proposed("sign-in", {
                evidence: [{ path: "src/auth.ts", symbol: "login" }],
                pages: [pageId],
                pagesToWrite: [],
                stateChart: {
                  applicability: "applicable",
                  reason: "The visitor waits while credentials are checked.",
                  linked: [{ ownerPageId: pageId, chartId: "sign-in" }],
                },
              }),
            ],
          }),
        ),
      });

      const snapshot = await run(agent, { trigger: "discovery" });
      expect(snapshot).toMatchObject({ phase: "complete", trigger: "discovery" });
      expect(agent.calls[0].prompt).toContain(`${pageId} — Sign-in (flow)`);
      expect(agent.calls[0].prompt).toContain("State charts: sign-in.");
      expect(agent.calls[0].prompt).toContain("A Page is not a Feature");

      expect(await approve(snapshot)).toMatchObject({ ok: true });
      const [feature] = (await loaded()).features;
      expect(feature.pages).toEqual([{ state: "linked", pageId }]);
      expect(feature.stateCharts).toMatchObject({
        applicability: "applicable",
        links: [{ state: "linked", ownerPageId: pageId, chartId: "sign-in" }],
      });
      expect(await pageFiles()).toEqual(["sign-in.mdx"]);
    });

    it("refuses a Page id or a chart the wiki does not hold, and retries", async () => {
      const pageId = await withPage();
      const bad = proposal({
        features: [
          proposed("sign-in", {
            pages: ["01JNOSUCHPAGE0000000000000"],
            stateChart: {
              applicability: "applicable",
              reason: "It has states.",
              linked: [{ ownerPageId: pageId, chartId: "no-such-chart" }],
            },
          }),
        ],
      });
      const agent = createFakeAgent({ respond: [answer(bad), answer(proposal())] });

      const snapshot = await run(agent, { trigger: "discovery" });
      expect(snapshot).toMatchObject({ phase: "complete" });
      expect(agent.calls[1].prompt).toContain("the wiki holds no Page with the id 01JNOSUCHPAGE0000000000000");
      expect(agent.calls[1].prompt).toContain('holds a State chart "no-such-chart"');
      expect(snapshot.usage.calls).toBe(2);
    });

    it("adds a Feature to an existing map without changing the ids it holds", async () => {
      await withPage();
      await approve(await run(createFakeAgent({ respond: answer(proposal()) }), { trigger: "discovery" }));
      const before = await loaded();

      const snapshot = await run(
        createFakeAgent({
          respond: answer(
            proposal({
              domains: [],
              features: [
                proposed("planning", {
                  domain: before.featureDomains[0].domainId,
                  evidence: [{ path: "src/plan.ts", symbol: "runBatch" }],
                }),
              ],
            }),
          ),
        }),
        { trigger: "discovery" },
      );
      expect(await approve(snapshot)).toMatchObject({ ok: true, changed: true });

      const after = await loaded();
      expect(after.mapId).toBe(before.mapId);
      expect(after.featureDomains).toEqual(before.featureDomains);
      expect(after.features.slice(0, before.features.length)).toEqual(before.features);
      expect(after.features.at(-1)).toMatchObject({ name: "Feature planning" });
    });

    it("rejects an addition that duplicates an existing Feature after correcting its goal in the same batch", async () => {
      await withPage();
      await approve(await run(createFakeAgent({ respond: answer(proposal()) }), { trigger: "discovery" }));
      const held = (await loaded()).features[0]!;
      const userGoal = "Find a command.";
      const agent = createFakeAgent({ respond: answer(proposal({
        domains: [], features: [proposed("find", { name: held.name, userGoal, domain: held.domainId })],
        corrections: [{ featureId: held.featureId, reason: "Clarify the scope.", userGoal }],
      })) });
      expect(await run(agent, { trigger: "discovery" })).toMatchObject({ phase: "error", failedStep: "proposing" });
      expect(agent.calls[1]?.prompt).toContain(held.featureId);
      expect((await loaded()).features[0]).toEqual(held);
    });

    it("refuses to propose a Feature the map already holds", async () => {
      await withPage();
      await approve(await run(createFakeAgent({ respond: answer(proposal()) }), { trigger: "discovery" }));
      const agent = createFakeAgent({ respond: answer(proposal({ domains: [], features: [proposed("search", { domain: null })] })) });

      const snapshot = await run(agent, { trigger: "discovery" });
      expect(snapshot).toMatchObject({ phase: "error", failedStep: "proposing" });
      expect(snapshot.error).toContain('the map already holds a Feature named "Feature search"');
    });

    it("judges a Feature that was undetermined, each way, with a reason", async () => {
      await withPage();
      const undetermined = (key: string) =>
        proposed(key, { stateChart: { applicability: "undetermined", reason: "Not examined." } });
      await approve(
        await run(
          createFakeAgent({
            respond: answer(proposal({ features: [undetermined("a"), undetermined("b"), undetermined("c")] })),
          }),
          { trigger: "discovery" },
        ),
      );
      const [a, b, c] = (await loaded()).features;

      const agent = createFakeAgent({
        respond: answer(
          proposal({
            domains: [],
            features: [],
            judgments: [
              {
                featureId: a.featureId,
                stateChart: { applicability: "applicable", reason: "It waits on a review.", toWrite: ["The review."] },
              },
              { featureId: b.featureId, stateChart: { applicability: "not-applicable", reason: "A static setting." } },
              { featureId: c.featureId, stateChart: { applicability: "undetermined", reason: "The UI could not be found." } },
            ],
          }),
        ),
      });
      const snapshot = await run(agent, { trigger: "discovery" });
      // The open questions are put to the Agent by Feature id.
      expect(agent.calls[0].prompt).toContain("State chart questions still open");
      expect(agent.calls[0].prompt).toContain(a.featureId);
      expect(snapshot.proposal?.judgments.map((judgment) => judgment.applicability)).toEqual([
        "applicable",
        "not-applicable",
        "undetermined",
      ]);

      // On a map that exists the review is a diff: each judgment is a change
      // to one Feature, named by the field it changes.
      expect(snapshot.proposal?.diff.features).toMatchObject([
        {
          kind: "changed",
          item: featureItem(a.featureId),
          fields: [{ field: "State chart", before: "undetermined. Not examined.", after: "applicable. It waits on a review." }],
          links: { added: ["State chart to write: The review."], removed: [] },
          // The Agent judged it on its evidence, so the write captures that again.
          reverified: true,
        },
        { kind: "changed", item: featureItem(b.featureId) },
        { kind: "changed", item: featureItem(c.featureId) },
      ]);

      expect(await approve(snapshot)).toMatchObject({ ok: true, changed: true });
      const after = (await loaded()).features;
      expect(after.map((feature) => feature.featureId)).toEqual([a.featureId, b.featureId, c.featureId]);
      expect(after.map((feature) => feature.stateCharts)).toEqual([
        {
          applicability: "applicable",
          reason: "It waits on a review.",
          links: [{ state: "pending", description: "The review." }],
        },
        { applicability: "not-applicable", reason: "A static setting." },
        { applicability: "undetermined", reason: "The UI could not be found." },
      ]);
    });

    it("captures evidence that was never captured, and leaves a declined Feature as it was", async () => {
      await withPage();
      await approve(await run(createFakeAgent({ respond: answer(proposal()) }), { trigger: "discovery" }));
      // A map recorded before CodeWiki captured evidence: no capture, no reason.
      const recorded = JSON.parse(await mapFile()) as { features: { evidence: { capture: unknown }[] }[] };
      expect(recorded.features.length).toBeGreaterThan(1);
      for (const feature of recorded.features) {
        for (const entry of feature.evidence) entry.capture = { state: "uncaptured" };
      }
      await writeFile(featureMapPath(wikiDir), JSON.stringify(recorded, null, 2) + "\n", "utf8");
      const [first, ...rest] = (await loaded()).features;

      const snapshot = await run(
        createFakeAgent({ respond: answer(proposal({ domains: [], features: [], judgments: [] })) }),
        { trigger: "discovery" },
      );
      // The Agent proposed nothing, and the review still lists each first capture.
      expect(snapshot.proposal?.diff.features).toMatchObject(
        [first, ...rest].map((feature) => ({
          kind: "changed",
          item: featureItem(feature.featureId),
          fields: [],
          reverified: true,
        })),
      );

      expect(await approve(snapshot, [featureItem(first.featureId)])).toMatchObject({ ok: true, changed: true });
      const after = (await loaded()).features;
      expect(after[0].evidence.map((entry) => entry.capture)).toEqual(
        first.evidence.map(() => ({ state: "uncaptured" })),
      );
      for (const feature of after.slice(1)) {
        expect(feature.evidence.every((entry) => entry.capture.state === "captured")).toBe(true);
      }

      // Nothing is left to capture on the Features that were approved.
      const again = await run(
        createFakeAgent({ respond: answer(proposal({ domains: [], features: [], judgments: [] })) }),
        { trigger: "discovery" },
      );
      expect(again.proposal?.diff.features.map((change) => change.item)).toEqual([featureItem(first.featureId)]);
    });

    it("corrects what a Feature says of itself, as a change with its reason, and keeps the Feature", async () => {
      await withPage();
      await approve(await run(createFakeAgent({ respond: answer(proposal()) }), { trigger: "discovery" }));
      const [search, signIn] = (await loaded()).features;

      const agent = createFakeAgent({
        respond: answer(
          proposal({
            domains: [],
            features: [],
            corrections: [
              {
                featureId: search.featureId,
                reason: "The app opens on the search box, not on a list of Pages.",
                expectedOutcome: " The search box is shown first. ",
              },
            ],
          }),
        ),
      });
      const snapshot = await run(agent, { trigger: "discovery" });
      // The Agent is shown the text the map holds, and asked for what is wrong in it.
      expect(agent.calls[0].prompt).toContain(`Expected outcome: ${search.expectedOutcome}`);
      expect(agent.calls[0].prompt).toContain("Asserted on: src/search.ts#searchWiki");
      expect(agent.calls[0].prompt).toContain("Text that is no longer true");
      expect(snapshot.proposal?.corrections).toEqual([
        {
          featureId: search.featureId,
          name: search.name,
          reason: "The app opens on the search box, not on a list of Pages.",
        },
      ]);
      expect(snapshot.proposal?.diff.features).toMatchObject([
        {
          kind: "changed",
          item: featureItem(search.featureId),
          fields: [
            { field: "Expected outcome", before: search.expectedOutcome, after: "The search box is shown first." },
          ],
          reverified: true,
        },
      ]);

      expect(await approve(snapshot)).toMatchObject({ ok: true, changed: true });
      const after = (await loaded()).features;
      expect(after[0]).toMatchObject({
        featureId: search.featureId,
        name: search.name,
        userGoal: search.userGoal,
        expectedOutcome: "The search box is shown first.",
        pages: search.pages,
      });
      expect(after[1]).toEqual(signIn);
    });

    it("leaves the text as it was when the reviewer unticks a correction", async () => {
      await withPage();
      await approve(await run(createFakeAgent({ respond: answer(proposal()) }), { trigger: "discovery" }));
      const [search] = (await loaded()).features;
      const before = await mapFile();

      const snapshot = await run(
        createFakeAgent({
          respond: answer(
            proposal({
              domains: [],
              features: [],
              corrections: [{ featureId: search.featureId, reason: "Wrong.", boundary: "Another boundary." }],
            }),
          ),
        }),
        { trigger: "discovery" },
      );
      expect(await approve(snapshot, [featureItem(search.featureId)])).toMatchObject({ ok: true, changed: false });
      expect(await mapFile()).toBe(before);
    });

    it("refuses a correction of a Feature the map does not hold, a second one, and one with no field", async () => {
      await withPage();
      await approve(await run(createFakeAgent({ respond: answer(proposal()) }), { trigger: "discovery" }));
      const [search] = (await loaded()).features;
      const agent = createFakeAgent({
        respond: answer(
          proposal({
            domains: [],
            features: [],
            corrections: [
              { featureId: "01JNOSUCHFEATURE00000000000", reason: "Wrong.", boundary: "B." },
              { featureId: search.featureId, reason: "Wrong." },
              { featureId: search.featureId, reason: "Wrong again.", userGoal: "G." },
            ],
          }),
        ),
      });

      const snapshot = await run(agent, { trigger: "discovery" });
      expect(snapshot).toMatchObject({ phase: "error", failedStep: "proposing" });
      expect(snapshot.error).toContain("the map holds no Feature with the id 01JNOSUCHFEATURE00000000000");
      expect(snapshot.error).toContain("names no field to correct");
      expect(snapshot.error).toContain("is corrected more than once");
    });

    it("has no field for a new name in a correction: a rename is not a proposal's to make", async () => {
      await withPage();
      await approve(await run(createFakeAgent({ respond: answer(proposal()) }), { trigger: "discovery" }));
      const [search] = (await loaded()).features;
      const renamed = {
        ...proposal({ domains: [], features: [] }),
        corrections: [{ featureId: search.featureId, reason: "A better name.", name: "Find things" }],
      };

      const snapshot = await run(createFakeAgent({ respond: answer(renamed) }), { trigger: "discovery" });
      expect(snapshot).toMatchObject({ phase: "error", failedStep: "proposing" });
    });

    it("refuses a judgment on a Feature that is already judged, or that the map does not hold", async () => {
      await withPage();
      await approve(await run(createFakeAgent({ respond: answer(proposal()) }), { trigger: "discovery" }));
      const [search] = (await loaded()).features;
      const agent = createFakeAgent({
        respond: answer(
          proposal({
            domains: [],
            features: [],
            judgments: [
              { featureId: search.featureId, stateChart: { applicability: "applicable", reason: "Changed my mind." } },
              { featureId: "01JNOSUCHFEATURE00000000000", stateChart: { applicability: "not-applicable", reason: "None." } },
            ],
          }),
        ),
      });

      const snapshot = await run(agent, { trigger: "discovery" });
      expect(snapshot).toMatchObject({ phase: "error", failedStep: "proposing" });
      expect(snapshot.error).toContain("is already judged");
      expect(snapshot.error).toContain("the map holds no Feature with the id 01JNOSUCHFEATURE00000000000");
    });
  });
  describe("hand-overs", () => {
    it("writes a hand-over to a proposed Feature by the id it mints, and leaves out one to a dropped Feature", async () => {
      const snapshot = await run(
        createFakeAgent({
          respond: answer(
            proposal({
              features: [
                proposed("search"),
                proposed("sign-in", {
                  evidence: [{ path: "src/auth.ts", symbol: "login" }],
                  handsOverTo: [{ feature: "search" }, { feature: "ghost" }],
                }),
                proposed("ghost", { evidence: [{ path: "src/nowhere.ts", symbol: "nothing" }] }),
              ],
            }),
          ),
        }),
      );

      expect(snapshot.proposal?.diff.features[1]).toMatchObject({
        name: "Feature sign-in",
        links: expect.arrayContaining(["Hands over to “Feature search”"]),
      });
      expect(await approve(snapshot)).toMatchObject({ ok: true });
      const [search, signIn] = (await loaded()).features;
      expect(signIn!.handsOverTo).toEqual([{ featureId: search!.featureId }]);
    });

    it("adds a hand-over to a Feature the map holds through a correction, and shows the map's hand-overs to the next run", async () => {
      await withPage();
      await approve(await run(createFakeAgent({ respond: answer(proposal()) }), { trigger: "discovery" }));
      const [search, signIn] = (await loaded()).features;

      const corrected = await run(
        createFakeAgent({
          respond: answer(
            proposal({
              domains: [],
              features: [],
              corrections: [
                {
                  featureId: signIn!.featureId,
                  reason: "Signing in takes the reader to the search box.",
                  handsOverTo: [{ feature: search!.featureId }],
                },
              ],
            }),
          ),
        }),
        { trigger: "discovery" },
      );
      expect(corrected.proposal?.corrections).toMatchObject([{ featureId: signIn!.featureId }]);
      expect(corrected.proposal?.diff.features).toMatchObject([
        { kind: "changed", links: { added: ["Hands over to “Feature search”"], removed: [] } },
      ]);
      expect(await approve(corrected)).toMatchObject({ ok: true, changed: true });
      expect((await loaded()).features[1]!.handsOverTo).toEqual([{ featureId: search!.featureId }]);

      const agent = createFakeAgent({ respond: answer(proposal({ domains: [], features: [] })) });
      await run(agent, { trigger: "discovery" });
      expect(agent.calls[0].prompt).toContain("Hands over to: Feature search");
    });

    it("shows the Agent each Feature's non-goals, where a boundary often names the Feature that takes over", async () => {
      await withPage();
      const first = proposal({
        features: [
          proposed("search", { nonGoals: ["Signing in, which is Feature sign-in."] }),
          proposed("sign-in", { evidence: [{ path: "src/auth.ts", symbol: "login" }] }),
        ],
      });
      await approve(await run(createFakeAgent({ respond: answer(first) }), { trigger: "discovery" }));

      const agent = createFakeAgent({ respond: answer(proposal({ domains: [], features: [] })) });
      await run(agent, { trigger: "discovery" });
      expect(agent.calls[0].prompt).toContain("Not part of it: Signing in, which is Feature sign-in.");
    });

    it("refuses a hand-over to itself, to a name nothing holds, twice to one Feature, or to another project outside a Workspace run", async () => {
      const snapshot = await run(
        createFakeAgent({
          respond: answer(
            proposal({
              features: [
                proposed("search", {
                  handsOverTo: [
                    { feature: "search" },
                    { feature: "nowhere" },
                    { feature: "sign-in" },
                    { feature: "sign-in" },
                    { project: "01M7E2E000000000000000000B", feature: "01M7E2E000000000000000000F" },
                  ],
                }),
                proposed("sign-in", { evidence: [{ path: "src/auth.ts", symbol: "login" }] }),
              ],
            }),
          ),
        }),
      );

      expect(snapshot).toMatchObject({ phase: "error", failedStep: "proposing" });
      expect(snapshot.error).toContain("a Feature does not hand over to itself");
      expect(snapshot.error).toContain('"nowhere" is neither a proposed key nor a Feature id of the map');
      expect(snapshot.error).toContain("names the same Feature more than once");
      expect(snapshot.error).toContain("only a Workspace run names another project");
    });

    it("refuses on approval, through the app's check, a hand-over to a Feature another project retired", async () => {
      const api = "01M7E2E000000000000000000B";
      const target = "01M7E2E000000000000000000F";
      await writeFile(join(root, "src", "search.ts"), TRANSITION_SOURCE);
      const snapshot = await run(
        createFakeAgent({
          respond: answer(
            proposal({ features: [proposed("search", { handsOverTo: [{
              project: api, feature: target, transition: { path: "src/search.ts", lines: [2, 2] },
            }] })] }),
          ),
        }),
        {
          workspace: {
            name: "Shop",
            text: "Project id: " + api + "\nFeature id: " + target,
            requestRanges: new Map(),
            sourceFingerprints: new Map([["src/search.ts", sourceFingerprint(TRANSITION_SOURCE)]]),
            members: [
              { name: "api", projectId: api, features: [{ featureId: target, name: "Pay" }] },
            ],
          },
        },
      );
      expect(snapshot.proposal?.diff.features[0]).toMatchObject({
        links: expect.arrayContaining(["Hands over to “Pay (api)” in another project (transition Reference src/search.ts#L2-2)"]),
      });

      const refused = await approveMapProposal({
        cwd: root,
        wikiDir,
        authority: "human",
        runId: snapshot.id,
        git: git.git,
        foreignFeatures: async () => "retired",
      });
      expect(refused).toMatchObject({ ok: false, code: "invalid" });
      expect(await mapFileOrNull()).toBeNull();
    });

    it("hands a cross-member hand-over to the store of the Workspace the run was started from, never to the map", async () => {
      const api = "01M7E2E000000000000000000B";
      const target = "01M7E2E000000000000000000F";
      await writeFile(join(root, "src", "search.ts"), TRANSITION_SOURCE);
      const snapshot = await run(
        createFakeAgent({
          respond: answer(
            proposal({ features: [proposed("search", { handsOverTo: [{
              project: api, feature: target, transition: { path: "src/search.ts", lines: [2, 2] },
            }] })] }),
          ),
        }),
        {
          workspace: {
            name: "Shop",
            text: "Project id: " + api + "\nFeature id: " + target,
            requestRanges: new Map(),
            sourceFingerprints: new Map([["src/search.ts", sourceFingerprint(TRANSITION_SOURCE)]]),
            members: [
              { name: "api", projectId: api, features: [{ featureId: target, name: "Pay" }] },
            ],
          },
          workspaceId: "ws-shop",
        },
      );
      expect(snapshot).toMatchObject({ phase: "complete", workspaceId: "ws-shop" });

      const asked: (string | null)[] = [];
      const stored: unknown[] = [];
      const approved = await approveMapProposal({
        cwd: root,
        wikiDir,
        authority: "human",
        runId: snapshot.id,
        git: git.git,
        foreignFeatures: async () => "held",
        crossMember: (workspaceId) => {
          asked.push(workspaceId);
          return { check: async () => [], write: async (entries) => void stored.push(...entries) };
        },
      });

      if (!approved.ok) throw new Error(approved.message);
      expect(asked).toEqual(["ws-shop"]);
      expect(stored).toEqual([expect.objectContaining({ to: { projectId: api, featureId: target }, unverified: false })]);
      expect((await loaded()).features[0]!.handsOverTo).toEqual([]);
    });
  });
});
