import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TRUNK_REMOTE_ENV } from "@/lib/git";
import { isRunInFlight } from "@/lib/runs/run-model";
import { loadFeatureMap, readFeatureMap } from "@/lib/wiki/feature-map/load";
import { NO_FEATURE_MAP } from "@/lib/wiki/feature-map/revision";
import { savePage } from "@/lib/wiki/generation/save-page";
import { pageRevision, retryBinding } from "@/lib/wiki/map-integrator/binding";
import { readFailedBindings } from "@/lib/wiki/map-integrator/binding-store";
import { draftOfMap } from "@/lib/wiki/map-integrator/draft";
import { integrateFeatureMap } from "@/lib/wiki/map-integrator/integrate";
import { CODEWIKI_PAGE_COMPLETE } from "@/lib/wiki/page/page-completeness";
import { checkPageRenderability } from "@/lib/wiki/page/renderability";
import { _resetPlacementMemoForTests } from "@/lib/wiki/placement/evidence-placement";
import { createFakeAgent } from "@/test/agents";
import { scratchDir } from "@/test/scratch-dir";
import { stampingGit } from "@/test/stamping-git";
import { VALID_MODEL } from "@/test/state-chart-page";
import {
  approveChartEnhancement,
  cancelChartEnhancement,
  clearChartEnhancements,
  discardChartEnhancement,
  getChartEnhancement,
  resolveChartEnhancement,
  resolveChartUpdate,
  startChartEnhancement,
  type ChartEnhancementInput,
  type ChartEnhancementSnapshot,
} from "./chart-enhancement";

const DESCRIPTION = "Signing in, from the form to a session.";
const CHART_ID = "signing-in-from-the-form-to-a-session";

const BODY =
  "# Sign-in\n\nWhat a visitor sees while signing in.\n\n## Signing in\n\n" +
  'Signing in starts at <Citation path="src/auth.ts" symbol="login" /> and a session ends at\n' +
  '<Citation path="src/auth.ts" symbol="logout" />.\n';

const chart = (id: string) => `<StateChart\n  model={${VALID_MODEL.replace('id: "sign-in"', `id: "${id}"`)}}\n/>\n`;

describe("the State chart enhancement", () => {
  let root: string;
  let wikiDir: string;
  let git: ReturnType<typeof stampingGit>;
  let pageId: string;
  let featureId: string;

  const pageFile = () => readFile(join(wikiDir, "sign-in.mdx"), "utf8");

  /** The whole Page as an Agent answers it: the Page on disk with `added` after its body. */
  const answered = async (added: string) =>
    "````mdx\n" + (await pageFile()).trimEnd() + "\n\nThe chart below shows it.\n\n" + added + "````\n" + CODEWIKI_PAGE_COMPLETE;

  const input = (agent: ChartEnhancementInput["agent"]): ChartEnhancementInput => ({
    cwd: root,
    wikiDir,
    agent,
    authority: "human",
    pageId,
    featureId,
    description: DESCRIPTION,
    git: git.git,
    sleep: async () => {},
  });

  async function settled(): Promise<ChartEnhancementSnapshot> {
    for (let i = 0; i < 400; i++) {
      const snapshot = getChartEnhancement(root);
      if (snapshot && !isRunInFlight(snapshot.phase)) return snapshot;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error("the run did not settle");
  }

  async function run(agent: ChartEnhancementInput["agent"]): Promise<ChartEnhancementSnapshot> {
    expect(startChartEnhancement(input(agent)).ok).toBe(true);
    return settled();
  }

  const approve = (snapshot: ChartEnhancementSnapshot) =>
    approveChartEnhancement({ cwd: root, wikiDir, authority: "human", runId: snapshot.id, git: git.git });

  beforeEach(async () => {
    vi.stubEnv(TRUNK_REMOTE_ENV, "");
    _resetPlacementMemoForTests();
    root = await scratchDir("codewiki-chart-enhancement-");
    wikiDir = join(root, ".codewiki");
    await mkdir(join(root, "src"), { recursive: true });
    await mkdir(wikiDir, { recursive: true });
    await writeFile(
      join(root, "src", "auth.ts"),
      "export function login() { return 1; }\nexport function logout() { return 2; }\n",
      "utf8",
    );
    git = stampingGit({ cwd: root, files: ["src/auth.ts"], dirtyFiles: [] });

    const created = await savePage(
      { title: "Sign-in", type: "flow", body: BODY },
      { cwd: root, wikiDir, authority: "direct", git: git.git },
    );
    if (created.status !== "created") throw new Error(created.status);
    pageId = created.page.id;

    const written = await integrateFeatureMap({
      cwd: root,
      wikiDir,
      authority: "human",
      baseRevision: NO_FEATURE_MAP,
      git: git.git,
      draft: {
        appScope: "A small app.",
        checkedScope: [],
        unknowns: [],
        featureDomains: [],
        features: [
          {
            ref: { kind: "new", key: "sign-in" },
            name: "Sign in",
            userGoal: "Get into the app.",
            actor: "A visitor",
            expectedOutcome: "A session.",
            boundary: "Signing in only.",
            nonGoals: [],
            domain: null,
            evidence: [{ kind: "symbol", path: "src/auth.ts", symbol: "login" }],
            pages: [{ state: "linked", pageId }],
            stateCharts: {
              applicability: "applicable",
              reason: "The visitor waits while credentials are checked.",
              links: [{ state: "pending", description: DESCRIPTION }],
            },
            verify: true,
            replaces: [],
          },
        ],
        removedFeatures: [],
        removedFeatureDomains: [],
      },
    });
    if (!written.ok) throw new Error(written.message);
    featureId = written.map.features[0].featureId;
  });

  afterEach(async () => {
    clearChartEnhancements(root);
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  });

  it("proposes the Page with the chart added, under the id CodeWiki chose, and writes nothing", async () => {
    const before = await pageFile();
    const agent = createFakeAgent({ respond: await answered(chart(CHART_ID)) });

    const snapshot = await run(agent);
    expect(snapshot).toMatchObject({
      phase: "complete",
      step: "review",
      target: { kind: "add", pageId, featureId, description: DESCRIPTION, chartId: CHART_ID },
      proposal: { slug: "sign-in", title: "Sign-in" },
    });
    expect(snapshot.proposal?.before).toBe(BODY);
    expect(snapshot.proposal?.after).toContain(`id: "${CHART_ID}"`);
    expect(snapshot.proposal?.after.startsWith(BODY.trimEnd())).toBe(true);
    expect(snapshot.usage.calls).toBe(1);
    // The Agent was told which id to use and to leave the rest alone.
    expect(agent.calls[0].prompt).toContain(`must be exactly \`"${CHART_ID}"\``);
    expect(agent.calls[0].prompt).toContain("Change nothing else.");
    expect(agent.calls[0].prompt).toContain("### State charts");
    expect(await pageFile()).toBe(before);
  });

  it("writes the reviewed Page on approval: the chart is on it and its identity is kept", async () => {
    const snapshot = await run(createFakeAgent({ respond: await answered(chart(CHART_ID)) }));
    const result = await approve(snapshot);

    expect(result).toMatchObject({ ok: true, page: { id: pageId, slug: "sign-in" }, target: { chartId: CHART_ID } });
    const read = await checkPageRenderability(await pageFile());
    expect(read).toMatchObject({ ok: true, frontmatter: { id: pageId, title: "Sign-in" }, stateCharts: [{ id: CHART_ID }] });
    expect(getChartEnhancement(root)).toBeNull();
    // Once the update is published the chart is read from the Page and bound.
    expect(result).toMatchObject({ bindings: [{ state: "bound", page: false, charts: [CHART_ID] }] });
    const map = await loadFeatureMap(wikiDir);
    expect(map.status === "ok" && map.map.features[0].stateCharts).toMatchObject({
      links: [{ state: "linked", ownerPageId: pageId, chartId: CHART_ID }],
    });
    expect(await readFailedBindings(wikiDir)).toEqual([]);
  });

  it("keeps the updated Page and the pending link when the map changed since the run started", async () => {
    const snapshot = await run(createFakeAgent({ respond: await answered(chart(CHART_ID)) }));
    // Another writer changes the map while the proposal waits for its review.
    const load = await readFeatureMap(wikiDir);
    if (load.load.status !== "ok" || load.revision === null) throw new Error("no map");
    const moved = await integrateFeatureMap({
      cwd: root,
      wikiDir,
      authority: "human",
      baseRevision: load.revision,
      git: git.git,
      draft: { ...draftOfMap(load.load.map), unknowns: ["Whether there is single sign-on."] },
    });
    if (!moved.ok) throw new Error(moved.message);

    const result = await approve(snapshot);

    // The Page write held, and it stays: a refused binding removes nothing.
    expect(result).toMatchObject({ ok: true, bindings: [{ state: "refused", code: "map-changed" }] });
    expect(await checkPageRenderability(await pageFile())).toMatchObject({ ok: true, stateCharts: [{ id: CHART_ID }] });
    const map = await loadFeatureMap(wikiDir);
    expect(map.status === "ok" && map.map.features[0].stateCharts).toMatchObject({
      links: [{ state: "pending", description: DESCRIPTION }],
    });

    // The binding is retried by itself: no run, no Agent, no second Page write.
    const [failed] = await readFailedBindings(wikiDir);
    const page = await pageFile();
    const retried = await retryBinding({ cwd: root, wikiDir, authority: "human", failed, git: git.git });
    expect(retried).toMatchObject({ state: "bound", charts: [CHART_ID] });
    expect(await pageFile()).toBe(page);
    expect(await readFailedBindings(wikiDir)).toEqual([]);
  });

  it("sends back a chart written under another id, and one the gate refuses, for the one retry", async () => {
    const dangling = chart(CHART_ID).replace('to: "signed-in"', 'to: "dashboard"');
    const agent = createFakeAgent({ respond: [await answered(chart("sign-in")), await answered(chart(CHART_ID))] });
    expect(await run(agent)).toMatchObject({ phase: "complete", usage: { calls: 2 } });
    expect(agent.calls[1].prompt).toContain(`The page holds no State chart with the id "${CHART_ID}"`);

    clearChartEnhancements(root);
    const refused = await run(createFakeAgent({ respond: await answered(dangling) }));
    expect(refused).toMatchObject({ phase: "error", failedStep: "writing", proposal: null });
    expect(refused.error).toContain('no state has the id "dashboard"');
    expect(await pageFile()).not.toContain("<StateChart");
  });

  it("refuses an answer that rewrites the Page into one that no longer passes", async () => {
    const before = await pageFile();
    const gutted = "````mdx\n---\ntitle: Sign-in\n---\n\n" + chart(CHART_ID) + "````\n" + CODEWIKI_PAGE_COMPLETE;

    const snapshot = await run(createFakeAgent({ respond: gutted }));
    // The chart's evidence keys name Citations the gutted body no longer has.
    expect(snapshot).toMatchObject({ phase: "error", failedStep: "writing" });
    expect(snapshot.error).toContain("is not the key of a visible <Citation>");
    expect(await pageFile()).toBe(before);
  });

  it("refuses the write when the Page changed since the proposal, and keeps what was written since", async () => {
    const snapshot = await run(createFakeAgent({ respond: await answered(chart(CHART_ID)) }));
    const edited = await savePage(
      { id: pageId, title: "Sign-in", type: "flow", body: `${BODY}\nA sentence added meanwhile.\n` },
      { cwd: root, wikiDir, authority: "direct", git: git.git },
    );
    expect(edited.status).toBe("updated");
    const meanwhile = await pageFile();

    expect(await approve(snapshot)).toMatchObject({ ok: false, code: "conflict" });
    expect(await pageFile()).toBe(meanwhile);
    // The proposal is kept, so the reviewer sees what was refused.
    expect(getChartEnhancement(root)?.id).toBe(snapshot.id);
  });

  it("names the Page revision the diff is against, and refuses an approval that names another", async () => {
    const before = await pageFile();
    const snapshot = await run(createFakeAgent({ respond: await answered(chart(CHART_ID)) }));
    expect(snapshot.proposal?.pageRevision).toBe(pageRevision(before));

    const refused = await approveChartEnhancement({
      cwd: root,
      wikiDir,
      authority: "human",
      runId: snapshot.id,
      seenRevision: pageRevision(`${before}\nAnother Page.\n`),
      git: git.git,
    });

    expect(refused).toMatchObject({ ok: false, code: "conflict" });
    expect(await pageFile()).toBe(before);
    expect(
      await approveChartEnhancement({
        cwd: root,
        wikiDir,
        authority: "human",
        runId: snapshot.id,
        seenRevision: snapshot.proposal?.pageRevision,
        git: git.git,
      }),
    ).toMatchObject({ ok: true });
  });

  it("drops a discarded proposal and leaves the Page as it was", async () => {
    const before = await pageFile();
    const snapshot = await run(createFakeAgent({ respond: await answered(chart(CHART_ID)) }));

    expect(discardChartEnhancement(root, snapshot.id)).toBe(true);
    expect(getChartEnhancement(root)).toBeNull();
    expect(await approve(snapshot)).toMatchObject({ ok: false, code: "no-proposal" });
    expect(await pageFile()).toBe(before);
  });

  it("leaves the Page as it was when the run is cancelled", async () => {
    const before = await pageFile();
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    const agent = createFakeAgent({ respond: await answered(chart(CHART_ID)) });
    const invoke = agent.invoke.bind(agent);
    agent.invoke = async (prompt, opts) => {
      await held;
      return invoke(prompt, opts);
    };

    expect(startChartEnhancement(input(agent)).ok).toBe(true);
    cancelChartEnhancement(root);
    release();
    expect(await settled()).toMatchObject({ phase: "cancelled", proposal: null });
    expect(await pageFile()).toBe(before);
  });

  describe("what it refuses before it starts", () => {
    const resolve = (overrides: Partial<Parameters<typeof resolveChartEnhancement>[0]> = {}) =>
      resolveChartEnhancement({ wikiDir, authority: "human", pageId, featureId, description: DESCRIPTION, ...overrides });

    it("accepts a Page and a pending chart link the wiki holds", async () => {
      expect(await resolve()).toMatchObject({ ok: true, chartId: CHART_ID });
    });

    it("refuses a chart the Feature is not waiting for", async () => {
      expect(await resolve({ description: "Another chart." })).toMatchObject({ ok: false, code: "conflict" });
    });

    it("refuses a Feature or a Page the wiki does not hold", async () => {
      expect(await resolve({ featureId: "01JNOSUCHFEATURE00000000000" })).toMatchObject({ ok: false, code: "not-found" });
      expect(await resolve({ pageId: "01JNOSUCHPAGE0000000000000" })).toMatchObject({ ok: false, code: "not-found" });
    });

    it("refuses an Unattended run", async () => {
      expect(await resolve({ authority: "unattended" })).toMatchObject({ ok: false, code: "forbidden" });
    });

    it("refuses a Page that already holds the chart", async () => {
      const snapshot = await run(createFakeAgent({ respond: await answered(chart(CHART_ID)) }));
      await approve(snapshot);
      expect(await resolve()).toMatchObject({ ok: false, code: "conflict" });
    });
  });

  describe("updating a chart whose evidence moved", () => {
    /** The chart added and bound, then `login` changed: every transition citing it reads Stale. */
    async function staleChart() {
      await approve(await run(createFakeAgent({ respond: await answered(chart(CHART_ID)) })));
      await writeFile(
        join(root, "src", "auth.ts"),
        "export function login() { return 10; }\nexport function logout() { return 2; }\n",
        "utf8",
      );
    }
    const updateInput = (agent: ChartEnhancementInput["agent"]): ChartEnhancementInput => ({
      cwd: root,
      wikiDir,
      agent,
      authority: "human",
      pageId,
      chartId: CHART_ID,
      git: git.git,
      sleep: async () => {},
    });
    /** The Page on disk as an Agent answers it, with `find` replaced in the chart. */
    const edited = async (find: string, replacement: string) => {
      const page = await pageFile();
      expect(page).toContain(find);
      return "````mdx\n" + page.replace(find, replacement).trimEnd() + "\n````\n" + CODEWIKI_PAGE_COMPLETE;
    };
    const REJECT = 'effect: "An error appears above the form"';

    it("is offered only while a transition rests on Stale or Broken evidence", async () => {
      await approve(await run(createFakeAgent({ respond: await answered(chart(CHART_ID)) })));
      const update = { cwd: root, wikiDir, pageId, chartId: CHART_ID, git: git.git };
      expect(await resolveChartUpdate(update)).toMatchObject({ ok: false, code: "conflict" });

      await writeFile(join(root, "src", "auth.ts"), "export function login() { return 10; }\nexport function logout() { return 2; }\n", "utf8");
      const resolved = await resolveChartUpdate(update);
      expect(resolved).toMatchObject({ ok: true, evidence: { marked: ["submit", "accept", "reject"] } });
      expect(await resolveChartUpdate({ ...update, chartId: "no-such-chart" })).toMatchObject({ ok: false, code: "not-found" });
    });

    it("proposes the owner Page with the chart changed, names the change by id, and binds its Features again", async () => {
      await staleChart();
      const agent = createFakeAgent({ respond: await edited(REJECT, 'effect: "An error and a retry link appear"') });
      expect(startChartEnhancement(updateInput(agent)).ok).toBe(true);
      const snapshot = await settled();

      expect(snapshot).toMatchObject({ phase: "complete", target: { kind: "update", pageId, chartId: CHART_ID } });
      expect(snapshot.proposal?.chart).toEqual({
        chartId: CHART_ID,
        fields: [],
        states: [],
        transitions: [{ id: "reject", change: "changed", fields: ["effect"] }],
      });
      // The Agent was told which transitions moved, and why.
      expect(agent.calls[0]?.prompt).toContain("`reject` (stale)");

      const result = await approve(snapshot);
      expect(result).toMatchObject({ ok: true, bindings: [{ state: "unchanged" }] });
      expect(await pageFile()).toContain("An error and a retry link appear");
      // The Page was written with its evidence captured again: nothing rests on moved evidence now.
      expect(await resolveChartUpdate({ cwd: root, wikiDir, pageId, chartId: CHART_ID, git: git.git })).toMatchObject({
        ok: false,
        code: "conflict",
      });
      const map = await loadFeatureMap(wikiDir);
      expect(map.status === "ok" && map.map.features[0].stateCharts).toMatchObject({
        links: [{ state: "linked", ownerPageId: pageId, chartId: CHART_ID }],
      });
    });

    it("refuses an invalid chart in the proposal before anything is written", async () => {
      await staleChart();
      const before = await pageFile();
      const agent = createFakeAgent({ respond: await edited('to: "signed-in"', 'to: "dashboard"') });
      expect(startChartEnhancement(updateInput(agent)).ok).toBe(true);
      const snapshot = await settled();

      expect(snapshot.phase).toBe("error");
      expect(snapshot.proposal).toBeNull();
      expect(agent.calls).toHaveLength(2);
      expect(await pageFile()).toBe(before);
    });

    it("sends back a proposal that drops the chart id", async () => {
      await staleChart();
      const agent = createFakeAgent({ respond: await edited(`id: "${CHART_ID}"`, 'id: "renamed-chart"') });
      expect(startChartEnhancement(updateInput(agent)).ok).toBe(true);
      const snapshot = await settled();
      expect(snapshot.phase).toBe("error");
      expect(snapshot.error).toContain(`Keep it under exactly that id`);
    });
  });
});
