import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Agent } from "@/lib/agents/agent";
import { estimateTokens } from "@/lib/agents/token-usage";
import { contentHash } from "@/lib/code/hash";
import { WORKSPACE_MAP_FILE } from "@/lib/projects/workspace-location";
import type { ResolvedMember } from "@/lib/projects/workspaces";
import { isRunInFlight } from "@/lib/runs/run-model";
import { loadFeatureMap } from "@/lib/wiki/feature-map/load";
import type { Feature } from "@/lib/wiki/feature-map/schema";
import { serializeFeatureMap } from "@/lib/wiki/feature-map/serialize";
import { parseProjectId } from "@/lib/wiki/placement/policy";
import { featureMapPath } from "@/lib/wiki/store/layout";
import type { WikiTarget } from "@/lib/wiki/store/target";
import * as http from "@/lib/wiki/workspace/http-routes";
import { ConnectionIdSchema, serializeWorkspaceMap } from "@/lib/wiki/workspace/workspace-map-file";
import { createFakeAgent } from "@/test/agents";
import { testFeature, testMap } from "@/test/feature-map";
import { scratchDir } from "@/test/scratch-dir";
import { stampingGit } from "@/test/stamping-git";
import { approveMapProposal, clearMapRuns, getMapRun } from "./map-run";
import type { MapProposal } from "./proposal";
import {
  cancelWorkspaceMapRun,
  clearWorkspaceMapRuns,
  getWorkspaceMapRun,
  startWorkspaceMapRun,
  workspaceRunKey,
  type WorkspaceMapRunInput,
  type WorkspaceMapRunSnapshot,
} from "./workspace-run";

const WORKSPACE = "ws-1";
const SOURCE: Record<string, string> = {
  "README.md": "# Member\n",
  "src/search.ts": "export function searchWiki(query: string) { return query; }\n",
};
const id = (letter: string) => `01M7E2E${"0".repeat(18)}${letter}`;

function proposal(feature: string): MapProposal {
  return {
    appScope: `The ${feature} app.`,
    checkedScope: ["src"],
    unknowns: [],
    domains: [{ key: "using", name: "Using", parent: null }],
    features: [
      {
        key: feature,
        name: `Do ${feature}`,
        userGoal: `Get ${feature} done.`,
        actor: "A user",
        expectedOutcome: "It is done.",
        boundary: "Only this.",
        nonGoals: [],
        domain: "using",
        evidence: [{ path: "src/search.ts", symbol: "searchWiki" }],
        pages: [],
        pagesToWrite: [],
        stateChart: { applicability: "not-applicable", reason: "A single read." },
      },
    ],
    judgments: [],
  };
}

const answer = (value: unknown) => "```json\n" + JSON.stringify(value, null, 2) + "\n```\n";
const workspaceText = (prompt: string) => prompt.slice(
  prompt.indexOf("\n## Other projects in this Workspace"),
  prompt.indexOf("\n## Evidence CodeWiki collected"),
);
const projectId = (letter: string) => parseProjectId(id(letter))!;

function lineFeature(name: string, line: number): Feature {
  return {
    ...testFeature(name),
    evidence: [{ reference: { kind: "lines", path: "src/search.ts", lines: [line, line] }, capture: { state: "uncaptured" } }],
  };
}

type Fixture = { root: string; wikiDir: string; member: ResolvedMember };

describe("Feature map generation for a Workspace", () => {
  let base: string;
  let fixtures: Fixture[] = [];
  const git = (cwd: string) => stampingGit({ cwd, files: Object.keys(SOURCE), dirtyFiles: [] }).git;

  async function member(name: string, projectId: string | null): Promise<Fixture> {
    const root = join(base, name);
    const wikiDir = join(root, ".codewiki");
    await mkdir(join(root, "src"), { recursive: true });
    await mkdir(wikiDir, { recursive: true });
    for (const [path, text] of Object.entries(SOURCE)) await writeFile(join(root, path), text, "utf8");
    if (projectId) {
      await writeFile(join(wikiDir, "policy.json"), JSON.stringify({ project: { id: projectId } }), "utf8");
    }
    const fixture = {
      root,
      wikiDir,
      member: { identity: root, project: { path: root, name, addedAt: "2026-11-28T00:00:00.000Z" } },
    };
    fixtures.push(fixture);
    return fixture;
  }

  function input(
    members: ResolvedMember[],
    agentFor: (target: WikiTarget) => Promise<Agent>,
  ): WorkspaceMapRunInput {
    return {
      cwd: workspaceRunKey(WORKSPACE),
      agent: createFakeAgent({ respond: "" }),
      workspaceId: WORKSPACE,
      workspaceName: "Shop",
      members,
      contextMembers: members,
      workspaceLocation: null,
      authority: "human",
      agentFor,
      gitFor: (target) => git(target.cwd),
      pollMs: 2,
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, Math.min(ms, 2))),
    };
  }

  async function settled(): Promise<WorkspaceMapRunSnapshot> {
    for (let i = 0; i < 1000; i++) {
      const snapshot = getWorkspaceMapRun(WORKSPACE);
      if (snapshot && !isRunInFlight(snapshot.phase)) return snapshot;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error("the Workspace run did not settle");
  }

  const mapOrNull = (fixture: Fixture) => readFile(featureMapPath(fixture.wikiDir), "utf8").catch(() => null);

  beforeEach(async () => {
    base = await scratchDir("codewiki-workspace-map-run-");
    fixtures = [];
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    clearWorkspaceMapRuns(WORKSPACE);
    for (const fixture of fixtures) clearMapRuns(fixture.root);
    await rm(base, { recursive: true, force: true });
  });

  it.each(["codex", "claude", "deepseek"])("records the checkout boundary for %s in the run itself", async (id) => {
    const agent = createFakeAgent({ id, respond: "" });
    const started = startWorkspaceMapRun({ ...input([], async () => agent), agent });
    const held = await settled();
    for (const snapshot of [started.snapshot, held]) {
      if (id === "deepseek") expect(snapshot.checkoutNotice).toBeUndefined();
      else expect(snapshot.checkoutNotice).toMatch(/other checkouts.*outside/);
    }
  });

  it("gives each member its own proposal, one member after another, and writes no map", async () => {
    const web = await member("web", id("A"));
    const api = await member("api", id("B"));
    const order: string[] = [];
    const agentFor = async (target: WikiTarget) => {
      // The second member's Agent is resolved only once the first member's run rests.
      if (target.cwd === api.root) {
        const first = getMapRun(web.root);
        expect(first && isRunInFlight(first.phase)).toBe(false);
      }
      order.push(target.cwd);
      return createFakeAgent({ respond: answer(proposal(target.cwd === web.root ? "browse" : "pay")) });
    };

    expect(startWorkspaceMapRun(input([web.member, api.member], agentFor)).ok).toBe(true);
    const snapshot = await settled();

    expect(order).toEqual([web.root, api.root]);
    expect(snapshot.phase).toBe("complete");
    expect(snapshot.members.map((m) => [m.name, m.status, m.projectId, m.addedFeatures])).toEqual([
      ["web", "review", id("A"), 1],
      ["api", "review", id("B"), 1],
    ]);
    expect(snapshot.usage.calls).toBe(2);
    // Each proposal waits in its own project, named by the run that made it.
    expect(getMapRun(web.root)?.id).toBe(snapshot.members[0]!.runId);
    expect(getMapRun(api.root)?.workspace).toBe("Shop");
    // The Workspace an approval stores its cross-member Hand-overs in.
    expect(getMapRun(api.root)?.workspaceId).toBe(WORKSPACE);
    expect(await mapOrNull(web)).toBeNull();
    expect(await mapOrNull(api)).toBeNull();
  });

  it("writes only the approved member's map, and leaves the declined one as it was", async () => {
    const web = await member("web", id("A"));
    const api = await member("api", id("B"));
    const agentFor = async (target: WikiTarget) =>
      createFakeAgent({ respond: answer(proposal(target.cwd === web.root ? "browse" : "pay")) });
    startWorkspaceMapRun(input([web.member, api.member], agentFor));
    const snapshot = await settled();

    const approved = await approveMapProposal({
      cwd: web.root,
      wikiDir: web.wikiDir,
      authority: "human",
      runId: snapshot.members[0]!.runId!,
      git: git(web.root),
    });
    expect(approved).toMatchObject({ ok: true, changed: true });
    expect(await mapOrNull(web)).toContain("Do browse");
    expect(await mapOrNull(api)).toBeNull();
  });

  it("names a member with no Project id, offers nothing an Agent, and still serves the others", async () => {
    const web = await member("web", null);
    const api = await member("api", id("B"));
    const asked: string[] = [];
    const agentFor = async (target: WikiTarget) => {
      asked.push(target.cwd);
      return createFakeAgent({ respond: answer(proposal("pay")) });
    };
    startWorkspaceMapRun(input([web.member, api.member], agentFor));
    const snapshot = await settled();

    expect(asked).toEqual([api.root]);
    expect(snapshot.members[0]).toMatchObject({ status: "skipped", skip: { kind: "no-project-id" } });
    expect(snapshot.members[1]).toMatchObject({ status: "review" });
    // Nothing minted an id unasked.
    expect(await readFile(join(web.wikiDir, "policy.json"), "utf8").catch(() => null)).toBeNull();
  });

  it("names a member that is no longer registered as a gap", async () => {
    const api = await member("api", id("B"));
    const gone: ResolvedMember = { identity: join(base, "gone"), project: null };
    startWorkspaceMapRun(input([gone, api.member], async () => createFakeAgent({ respond: answer(proposal("pay")) })));
    const snapshot = await settled();

    expect(snapshot.members[0]).toMatchObject({ status: "skipped", skip: { kind: "not-registered" } });
    expect(snapshot.members[1]).toMatchObject({ status: "review" });
  });

  it("never replaces a proposal that still waits for review", async () => {
    const web = await member("web", id("A"));
    const agentFor = async () => createFakeAgent({ respond: answer(proposal("browse")) });
    startWorkspaceMapRun(input([web.member], agentFor));
    const first = await settled();
    const waiting = getMapRun(web.root)!.id;

    clearWorkspaceMapRuns(WORKSPACE);
    startWorkspaceMapRun(input([web.member], agentFor));
    const second = await settled();

    expect(first.members[0]!.status).toBe("review");
    expect(second.members[0]).toMatchObject({ status: "skipped", skip: { kind: "proposal-waiting" } });
    expect(getMapRun(web.root)!.id).toBe(waiting);
  });

  it.each([
    { scenario: "without HTTP evidence", withHttp: false, malformed: false },
    { scenario: "with HTTP evidence", withHttp: true, malformed: false },
    { scenario: "with unchanged malformed UTF-8 beside HTTP evidence", withHttp: true, malformed: true },
  ])("keeps genuine user transitions eligible for cross-member Hand-overs $scenario", async ({ withHttp, malformed }) => {
    const web = await member("web", id("A"));
    const api = await member("api", id("B"));
    // The api member already has a map on disk.
    const apiAgent = createFakeAgent({ respond: answer(proposal("pay")) });
    startWorkspaceMapRun(input([api.member], async () => apiAgent));
    const done = await settled();
    await approveMapProposal({
      cwd: api.root,
      wikiDir: api.wikiDir,
      authority: "human",
      runId: done.members[0]!.runId!,
      git: git(api.root),
    });
    clearWorkspaceMapRuns(WORKSPACE);

    const apiMap = await loadFeatureMap(api.wikiDir);
    if (apiMap.status !== "ok") throw new Error("the api member has no map");
    const pay = apiMap.map.features[0]!.featureId;
    const source = [
      "export async function searchWiki() {",
      withHttp ? '  await fetch("/checkout");' : "",
      '  location.assign("https://pay.example/checkout");',
      "}",
    ].join("\n");
    const bytes = malformed ? Buffer.concat([Buffer.from(`${source}\n// `), Buffer.from([0x80])]) : Buffer.from(source);
    await writeFile(join(web.root, "src", "search.ts"), bytes);
    if (withHttp) {
      await writeFile(join(api.root, "src", "search.ts"),
        'export function searchWiki() { app.get("/checkout", checkout); }\n');
    }

    const prompts: string[] = [];
    const browse = proposal("browse");
    browse.features[0]!.handsOverTo = [{ project: id("B"), feature: pay, transition: { path: "src/search.ts", lines: [3, 3] } }];
    const webAgent = createFakeAgent({
      respond: (prompt) => {
        prompts.push(prompt);
        return answer(browse);
      },
    });
    startWorkspaceMapRun(input([web.member, api.member], async (target) => target.cwd === web.root ? {
      ...webAgent,
      async invoke(prompt, opts) {
        expect(await readFile(join(opts.cwd, "src", "search.ts"), "utf8")).toContain("location.assign");
        return webAgent.invoke(prompt, opts);
      },
    } : apiAgent));
    await settled();

    expect(prompts[0]).toContain("## Other projects in this Workspace");
    expect(prompts[0]).toContain("#### api");
    expect(prompts[0]).toContain(`Project id: ${id("B")}`);
    expect(prompts[0]).toContain(`- ${pay} — Do pay: Get pay done.`);
    expect(prompts[0]?.includes("Outgoing GET /checkout")).toBe(withHttp);
    // The web member's proposal hands over to the api member's Feature, named as the brief listed it.
    const review = getMapRun(web.root)?.proposal;
    expect(review?.draft.features.at(-1)?.handsOverTo).toEqual([{
      projectId: id("B"), featureId: pay, transition: { kind: "lines", path: "src/search.ts", lines: [3, 3] },
    }]);
    expect(review?.diff.features.at(-1)).toMatchObject({
      links: ["Hands over to “Do pay (api)” in another project (transition Reference src/search.ts#L3-3)"],
    });
  });

  it.each([
    [undefined, "A separate local symbol or line range is required.", 'fetch("/health");\n', "src/search.ts"],
    [{ path: "src/search.ts", lines: [1, 1] }, "The transition Reference includes an HTTP request.", 'fetch("/health");\n', "src/search.ts"],
    [{ path: "src/search.ts", lines: [2, 2] }, "line range does not resolve.", 'fetch("/health");\n', "src/search.ts"],
    [{ path: "src/search.ts", lines: [2, 2] }, "The transition Reference includes an HTTP request.", 'fetch(\n  "/health"\n);\n', "src/search.ts"],
    [{ path: "src/client.ts", lines: [1, 1] }, "The transition Reference includes an HTTP request.", 'fetch("/health");\n', "src/Client.ts"],
  ] as const)("records an HTTP-only Hand-over in unknowns for transition %j", async (transition, reason, source, sourcePath) => {
    const web = await member("web", id("A"));
    const api = await member("api", id("B"));
    const health = lineFeature("Health", 1);
    await writeFile(join(web.root, sourcePath), source);
    await writeFile(join(api.root, "src", "search.ts"), 'app.get("/health", health);\n');
    await writeFile(featureMapPath(api.wikiDir), serializeFeatureMap(testMap([health])));
    const browse = proposal("browse");
    browse.features[0]!.evidence = [{ path: sourcePath, lines: [1, 1] }];
    browse.features[0]!.handsOverTo = [{
      project: id("B"), feature: health.featureId,
      ...(transition ? { transition: { ...transition, lines: [...transition.lines] } } : {}),
    }];
    const agent = createFakeAgent({ respond: answer(browse) });
    startWorkspaceMapRun({ ...input([web.member], async () => agent), contextMembers: [web.member, api.member] });
    expect((await settled()).members[0]?.status).toBe("review");
    expect(agent.calls).toHaveLength(1);
    expect(workspaceText(agent.calls[0]!.prompt)).toContain(health.featureId);
    const review = getMapRun(web.root)?.proposal;
    expect(review?.draft.features[0]?.handsOverTo).toEqual([]);
    const unknown = review?.diff.unknowns.added.find((entry) => entry.startsWith("Hand-over from Do browse to Health (api) remains unknown."));
    expect(unknown).toContain(reason);
    expect(await mapOrNull(web)).toBeNull();
  });

  it("keeps an independent Checkout target in the catalog alongside a matched /health request", async () => {
    const web = await member("web", id("A"));
    const api = await member("api", id("B"));
    const store = await member("store", id("C"));
    const checkout = testFeature("Checkout");
    await writeFile(join(web.root, "src", "search.ts"), [
      "export async function searchWiki() {",
      '  await fetch("/health");',
      '  location.assign("https://store.example/checkout");',
      "}",
    ].join("\n"));
    await writeFile(join(api.root, "src", "search.ts"), 'app.get("/health", health);\n');
    await writeFile(featureMapPath(api.wikiDir), serializeFeatureMap(testMap([lineFeature("Health", 1)])));
    await writeFile(featureMapPath(store.wikiDir), serializeFeatureMap(testMap([checkout])));
    const browse = proposal("browse");
    browse.features[0]!.handsOverTo = [{
      project: id("C"), feature: checkout.featureId, transition: { path: "src/search.ts", lines: [3, 3] },
    }];
    const agent = createFakeAgent({ respond: answer(browse) });
    startWorkspaceMapRun({ ...input([web.member], async () => agent), contextMembers: [web.member, api.member, store.member] });
    expect((await settled()).members[0]?.status).toBe("review");
    const brief = workspaceText(agent.calls[0]!.prompt);
    expect(brief).toContain("Outgoing GET /health");
    expect(brief).toContain(`${checkout.featureId} — Checkout`);
    expect(estimateTokens(brief)).toBeLessThanOrEqual(8000);
    expect(getMapRun(web.root)?.proposal?.diff.features[0]).toMatchObject({
      links: ["Hands over to “Checkout (store)” in another project (transition Reference src/search.ts#L3-3)"],
    });
  });

  it.each(["// A comment inserted after collection.\n", "\n"])(
    "keeps a transition citing a shifted request in unknowns after a source edit (%j)",
    async (insertedLine) => {
      const web = await member("web", id("A"));
      const api = await member("api", id("B"));
      const health = lineFeature("Health", 1);
      const caller = join(web.root, "src", "search.ts");
      const request = 'fetch("/health");\n';
      await writeFile(caller, request);
      await writeFile(join(api.root, "src", "search.ts"), 'app.get("/health", health);\n');
      await writeFile(featureMapPath(api.wikiDir), serializeFeatureMap(testMap([health])));
      const browse = proposal("browse");
      browse.features[0]!.evidence = [{ path: "src/search.ts", lines: [2, 2] }];
      browse.features[0]!.handsOverTo = [{
        project: id("B"), feature: health.featureId, transition: { path: "src/search.ts", lines: [2, 2] },
      }];
      const agent = createFakeAgent({ respond: answer(browse) });
      startWorkspaceMapRun({
        ...input([web.member], async () => {
          await writeFile(caller, insertedLine + request);
          return agent;
        }),
        contextMembers: [web.member, api.member],
      });
      expect((await settled()).members[0]?.status).toBe("review");
      expect(workspaceText(agent.calls[0]!.prompt)).toContain("src/search.ts:1");
      const review = getMapRun(web.root)?.proposal;
      expect(review?.draft.features[0]?.handsOverTo).toEqual([]);
      expect(review?.diff.unknowns.added).toContain(
        "Hand-over from Do browse to Health (api) remains unknown. src/search.ts: file changed since collection.",
      );
    },
  );

  it("keeps held links and stale captures when a correction offers only an unsupported cross-member Hand-over", async () => {
    const web = await member("web", id("A"));
    const api = await member("api", id("B"));
    const onward = lineFeature("Continue locally", 1);
    const browse = { ...lineFeature("Browse", 1), handsOverTo: [{ featureId: onward.featureId }] };
    const health = lineFeature("Health", 1);
    const stale = {
      state: "captured",
      contentHash: contentHash('fetch("/previous-health");'),
      snapshot: { commit: "0123456789ab", clean: true },
      capturedAt: "2026-11-28T00:00:00.000Z",
    } as const;
    browse.evidence[0]!.capture = stale;
    onward.evidence[0]!.capture = stale;
    await writeFile(join(web.root, "src", "search.ts"), 'fetch("/health");\n');
    await writeFile(join(api.root, "src", "search.ts"), 'app.get("/health", health);\n');
    await writeFile(featureMapPath(web.wikiDir), serializeFeatureMap(testMap([browse, onward])));
    await writeFile(featureMapPath(api.wikiDir), serializeFeatureMap(testMap([health])));
    const agent = createFakeAgent({ respond: answer({
      ...proposal("browse"), features: [], corrections: [{
        featureId: browse.featureId, reason: "The member uses the Health API.",
        handsOverTo: [{ project: id("B"), feature: health.featureId }],
      }],
    }) });
    startWorkspaceMapRun({ ...input([web.member], async () => agent), contextMembers: [web.member, api.member] });
    const snapshot = await settled();
    expect(snapshot.members[0]?.status).toBe("review");
    const review = getMapRun(web.root)?.proposal;
    expect(review?.draft.features[0]?.handsOverTo).toEqual([{
      feature: { kind: "existing", featureId: onward.featureId },
    }]);
    expect(review?.diff.unknowns.added).toContain(
      "Hand-over from Browse to Health (api) remains unknown. A separate local symbol or line range is required.",
    );
    expect(review?.corrections).toEqual([]);
    expect(review?.draft.features[0]?.verify).toBe(false);
    expect(await approveMapProposal({
      cwd: web.root, wikiDir: web.wikiDir, authority: "human",
      runId: snapshot.members[0]!.runId!, git: git(web.root),
    })).toMatchObject({ ok: true, changed: true });
    expect(await loadFeatureMap(web.wikiDir)).toMatchObject({
      status: "ok", map: {
        features: [{ evidence: [{ capture: stale }] }, { evidence: [{ capture: stale }] }],
        unknowns: expect.arrayContaining(review?.diff.unknowns.added ?? []),
      },
    });
  });

  it("keeps an explicit remote origin when the only matching route is local", async () => {
    const web = await member("web", id("A"));
    await writeFile(join(web.root, "src", "search.ts"), [
      'fetch("https://other.example/work");',
      'fetch("/work");',
      'app.get("/work", work);',
    ].join("\n"));
    const agent = createFakeAgent({ respond: answer({ ...proposal("browse"), features: [] }) });
    startWorkspaceMapRun(input([web.member], async () => agent));
    await settled();
    const brief = workspaceText(agent.calls[0]!.prompt);
    expect(brief.match(/Outgoing GET \/work/g)).toHaveLength(1);
    expect(brief).toContain("Outgoing GET /work at web");
    expect(brief).toContain("src/search.ts:1");
    expect(brief).toContain("Destination origin");
    expect(brief).not.toContain("→ GET /work");
  });

  it("ranks the matched incoming /notify ahead of 30 earlier unmatched calls", async () => {
    const web = await member("a-web", id("A"));
    const api = await member("z-api", id("B"));
    await writeFile(join(web.root, "src", "search.ts"), [
      ...Array.from({ length: 30 }, (_, i) => `fetch("/unmatched/${i}");`),
      'app.get("/notify", notify);',
    ].join("\n"));
    await writeFile(join(api.root, "src", "search.ts"), 'fetch("/notify");\n');
    const agent = createFakeAgent({ respond: answer({ ...proposal("browse"), features: [] }) });
    startWorkspaceMapRun({ ...input([web.member], async () => agent), contextMembers: [web.member, api.member] });
    await settled();
    const brief = workspaceText(agent.calls[0]!.prompt);
    expect(brief).toContain("### API observations\n- Incoming GET /notify");
    expect(brief.match(/Outgoing GET \/unmatched\//g)).toHaveLength(29);
    expect(brief).toContain("Outgoing GET /unmatched/28");
    expect(brief).not.toContain("Outgoing GET /unmatched/29");
    expect(brief).toContain("1 requests, 0 routes of listed requests");
  });

  it("shares one scan across retries and selected members, with scoped incoming and outgoing API evidence", async () => {
    const web = await member("web", id("A"));
    const api = await member("api", id("B"));
    const observer = await member("observer", null);
    const worker = await member("worker", id("C"));
    const missing = await member("missing", id("D"));
    await rm(missing.root, { recursive: true });
    const from = lineFeature("View orders", 1);
    const notify = lineFeature("See notifications", 2);
    const orders = lineFeature("Read orders", 1);
    const unrelated = lineFeature("Unrelated API Feature", 3);
    await writeFile(join(web.root, "src", "search.ts"), [
      'export function searchWiki() { return fetch("https://api.example/orders"); }',
      'app.get("/notify", notify);',
    ].join("\n"));
    await writeFile(join(api.root, "src", "search.ts"), [
      'app.get("/orders", orders);',
      'fetch("/notify");',
      'app.get("/another", another);',
    ].join("\n"));
    await writeFile(join(observer.root, "src", "search.ts"), 'fetch("/notify");\n');
    await writeFile(join(worker.root, "src", "search.ts"), 'app.get("/background", background);\n');
    await writeFile(featureMapPath(web.wikiDir), serializeFeatureMap(testMap([from, notify])));
    await writeFile(featureMapPath(api.wikiDir), serializeFeatureMap(testMap([orders, unrelated])));
    const location = join(base, "shared");
    await mkdir(location);
    const connectionId = ConnectionIdSchema.parse(id("E"));
    const fromEnd = { projectId: projectId("A"), featureId: from.featureId };
    const toEnd = { projectId: projectId("B"), featureId: orders.featureId };
    const storedMap = serializeWorkspaceMap({
      schemaVersion: 4, externals: [], handOvers: [{ from: fromEnd, to: toEnd }],
      connections: [{
        connectionId, verb: "calls", note: "", evidence: [],
        from: { kind: "feature", ...fromEnd }, to: { kind: "feature", ...toEnd },
      }],
    });
    const storedPath = join(location, WORKSPACE_MAP_FILE);
    await writeFile(storedPath, storedMap);
    const originalWeb = await mapOrNull(web);
    const originalApi = await mapOrNull(api);
    const originalScan = http.readHttpSurface;
    const scan = vi.spyOn(http, "readHttpSurface");
    const withDuplicate = {
      ...proposal("browse"),
      features: [],
      corrections: [{
        featureId: from.featureId, reason: "Repeat held Hand-over.",
        handsOverTo: [{ project: toEnd.projectId, feature: toEnd.featureId }],
      }],
    };
    const webAgent = createFakeAgent({ respond: [answer(withDuplicate), answer(proposal("browse"))] });
    const workerAgent = createFakeAgent({ respond: answer({ ...proposal("work"), features: [] }) });
    const run = {
      ...input([web.member, worker.member], async (target) => target.cwd === web.root ? webAgent : workerAgent),
      contextMembers: [web.member, api.member, observer.member, worker.member, missing.member],
      workspaceLocation: location,
      serviceBindings: [{
        callerProjectId: projectId("A"), calleeProjectId: projectId("B"),
        destination: { kind: "origin" as const, value: "https://api.example" },
      }],
    };
    startWorkspaceMapRun(run);
    const snapshot = await settled();
    expect(snapshot.members.map(({ name, status }) => [name, status])).toEqual([["web", "review"], ["worker", "review"]]);
    expect(snapshot.usage.calls).toBe(3);
    expect(scan.mock.calls.map(([root]) => root).sort()).toEqual([web.root, api.root, observer.root, worker.root].sort());
    const brief = workspaceText(webAgent.calls[0]!.prompt);
    expect(workspaceText(webAgent.calls[1]!.prompt)).toBe(brief);
    expect(webAgent.calls[1]!.prompt).toContain("this Hand-over is already held by the Workspace");
    expect(brief).toContain("Outgoing GET /orders");
    expect(brief).toContain("Incoming GET /notify at api");
    expect(brief).toContain("Incoming GET /notify at observer (Project id unknown)");
    expect(brief).toContain("ownership corroborated; evidence id [");
    expect(brief).toContain("ownership unresolved; evidence id unavailable");
    expect(brief).toContain("attribution line-range");
    expect(brief).toContain("Candidate [");
    expect(brief).toContain(`Connection ${connectionId} (approved`);
    expect(brief).toMatch(/^- Hand-over .* \(approved\)/m);
    expect(brief).toContain("missing: missing-member");
    expect(brief).toContain("observer: missing-project-id");
    expect(brief).toContain("observer: missing-feature-map");
    expect(brief).toContain("An HTTP call alone does not prove a user transition");
    expect(brief).toContain(orders.featureId);
    expect(brief.split("### Remote Features")[0]).not.toContain(unrelated.featureId);
    expect(brief).not.toContain(base);
    expect(workspaceText(workerAgent.calls[0]!.prompt)).not.toContain("/orders");
    expect(webAgent.calls[0]!.opts.cwd).toBe(web.root);
    expect(webAgent.calls[0]!.opts.toolset).toBeUndefined();
    const review = getMapRun(web.root)?.proposal;
    expect(review?.addedFeatures).toHaveLength(1);
    expect(review?.draft.features.at(-1)?.handsOverTo).toEqual([]);
    expect(await readFile(storedPath, "utf8")).toBe(storedMap);
    expect(await mapOrNull(web)).toBe(originalWeb);
    expect(await mapOrNull(api)).toBe(originalApi);
    expect(await mapOrNull(worker)).toBeNull();
    expect(getMapRun(api.root)).toBeNull();

    clearWorkspaceMapRuns(WORKSPACE);
    clearMapRuns(web.root);
    scan.mockClear();
    scan.mockImplementation(async (...args) => {
      const surface = await originalScan(...args);
      return { ...surface, calls: surface.calls.reverse(), routes: surface.routes.reverse() };
    });
    const repeatAgent = createFakeAgent({ respond: answer({ ...proposal("browse"), features: [] }) });
    startWorkspaceMapRun({
      ...run, members: [web.member], contextMembers: [...run.contextMembers].reverse(), agentFor: async () => repeatAgent,
    });
    await settled();
    expect(scan).toHaveBeenCalledTimes(4);
    expect(workspaceText(repeatAgent.calls[0]!.prompt)).toBe(brief);
  });

  it("budgets the rendered brief for a large Workspace and skips an unaffordable userGoal", async () => {
    const web = await member("web", id("A"));
    const remote = await Promise.all(Array.from({ length: 48 }, (_, index) => member(
      `member-${String(index).padStart(2, "0")}`,
      String(index + 1).padStart(26, "0"),
    )));
    const expensive = { ...testFeature("Too expensive"), userGoal: "giant goal ".repeat(5_000) };
    const affordable = testFeature("Affordable after the oversized Feature");
    await Promise.all(remote.map((fixture, index) => writeFile(featureMapPath(fixture.wikiDir), serializeFeatureMap(testMap(
      index === 0 ? [expensive, affordable] : Array.from({ length: 5 }, (_, i) =>
        ({ ...testFeature(`Feature ${index}-${i}`), userGoal: "Understand a concern in detail. ".repeat(15) }),
      ),
    )))));
    const agent = createFakeAgent({ respond: answer(proposal("browse")) });
    startWorkspaceMapRun({ ...input([web.member], async () => agent), contextMembers: [web.member, ...remote.map((each) => each.member)] });
    const snapshot = await settled();
    expect(snapshot.members).toHaveLength(1);
    expect(snapshot.members[0]?.status).toBe("review");
    const brief = workspaceText(agent.calls[0]!.prompt);
    expect(brief).toContain(affordable.featureId);
    expect(brief).not.toContain(expensive.featureId);
    expect(brief).toMatch(/, [1-9]\d* remote Features\./);
    expect(estimateTokens(brief)).toBeLessThanOrEqual(8_000);
    expect(estimateTokens(brief)).toBeGreaterThan(7_800);
  });

  it("skips oversized API evidence and caps candidates and detailed samples in the Agent prompt", async () => {
    const web = await member("web", id("A"));
    const api = await member("api", id("B"));
    const paths = ["/" + "oversized".repeat(500), "/orders/a", "/orders/b", "/orders/c", "/orders/d", "/orders/e", "/invoice", "/last"];
    const caller = lineFeature("Load records", 1);
    caller.evidence[0]!.reference = { kind: "lines", path: "src/search.ts", lines: [1, paths.length] };
    const orders = lineFeature("Read orders", 1);
    orders.evidence[0]!.reference = { kind: "lines", path: "src/search.ts", lines: [1, 6] };
    await writeFile(join(web.root, "src", "search.ts"), paths.map((path) => `fetch("${path}");`).join("\n"));
    await writeFile(join(api.root, "src", "search.ts"), paths.map((path) => `app.get("${path}", get);`).join("\n"));
    await writeFile(featureMapPath(web.wikiDir), serializeFeatureMap(testMap([caller])));
    await writeFile(featureMapPath(api.wikiDir), serializeFeatureMap(testMap([
      orders, lineFeature("Read invoices", 7), lineFeature("Read last record", 8),
    ])));
    const agent = createFakeAgent({ respond: answer({ ...proposal("browse"), features: [] }) });
    startWorkspaceMapRun({
      ...input([web.member], async () => agent),
      contextMembers: [web.member, api.member],
      contextBudget: { tokens: 2400, candidates: 2, detailSamples: 2 },
    });
    await settled();
    const brief = workspaceText(agent.calls[0]!.prompt);
    expect(brief.match(/^- Candidate /gm)).toHaveLength(2);
    expect(brief).toContain("Samples 2/6");
    expect(brief).toContain("1 candidates, 4 samples of listed candidates, 6 requests");
    expect(brief).not.toContain("oversized");
    expect(brief).toContain("Outgoing GET /orders/a");
    expect(estimateTokens(brief)).toBeLessThanOrEqual(2400);
  });

  it("counts inbound requests when their routes are all deferred by the shared scan", async () => {
    const web = await member("web", id("A"));
    const early = await member("early", id("B"));
    const late = await member("late", id("C"));
    await writeFile(join(web.root, "src", "search.ts"), 'fetch("/orders");\n'.repeat(64));
    await writeFile(join(early.root, "src", "search.ts"), 'app.get("/orders", orders);\n'.repeat(32));
    await writeFile(join(late.root, "src", "search.ts"), 'app.get("/orders", orders);\n');
    const agent = createFakeAgent({ respond: answer({ ...proposal("orders"), features: [] }) });
    startWorkspaceMapRun({
      ...input([late.member], async () => agent),
      contextMembers: [web.member, early.member, late.member],
    });
    await settled();
    const brief = workspaceText(agent.calls[0]!.prompt);
    expect(brief).toContain("64 requests, 0 routes of listed requests");
    expect(brief).toContain("64 inbound pairs without retained routes, 64 deferred pairs");
    expect(brief).not.toContain("Incoming GET /orders");
  });

  it("stops the queue on a failure before the first proposal and retains the cause", async () => {
    const web = await member("web", id("A"));
    const evidence = await import("@/lib/wiki/workspace/relationship-evidence");
    vi.spyOn(evidence, "collectWorkspaceRelationshipEvidence").mockRejectedValueOnce(new Error("Could not collect evidence."));
    const agentFor = vi.fn(async () => createFakeAgent({ respond: answer(proposal("browse")) }));
    startWorkspaceMapRun(input([web.member], agentFor));
    const snapshot = await settled();
    expect(snapshot).toMatchObject({ phase: "error", error: expect.stringContaining("Could not collect evidence.") });
    expect(snapshot.members.map(({ status }) => status)).toEqual(["unstarted"]);
    expect(agentFor).not.toHaveBeenCalled();
  });

  it("cancels during the shared scan without starting another scan or resolving an Agent", async () => {
    const web = await member("web", id("A"));
    const api = await member("api", id("B"));
    const started = Promise.withResolvers<AbortSignal>();
    const blocked = Promise.withResolvers<http.HttpSurface>();
    const scan = vi.spyOn(http, "readHttpSurface").mockImplementation((_root, options) => {
      if (!options?.signal) throw new Error("Workspace evidence scans must receive the run signal");
      started.resolve(options.signal);
      return blocked.promise;
    });
    const agentFor = vi.fn(async () => createFakeAgent({ respond: answer(proposal("browse")) }));
    startWorkspaceMapRun(input([web.member, api.member], agentFor));
    const signal = await started.promise;
    cancelWorkspaceMapRun(WORKSPACE);
    const snapshot = await settled();
    expect(signal.aborted).toBe(true);
    expect(snapshot.phase).toBe("cancelled");
    expect(snapshot.members.map(({ status }) => status)).toEqual(["cancelled", "cancelled"]);
    blocked.resolve({ calls: [], routes: [], truncated: false });
    await new Promise((resolve) => setImmediate(resolve));
    expect(scan).toHaveBeenCalledTimes(1);
    expect(agentFor).not.toHaveBeenCalled();
  });

  it("settles cancellation while a member's Agent resolution is pending", async () => {
    const web = await member("web", id("A"));
    const api = await member("api", id("B"));
    const started = Promise.withResolvers<void>();
    const blocked = Promise.withResolvers<Agent>();
    const agentFor = vi.fn(() => {
      started.resolve();
      return blocked.promise;
    });
    startWorkspaceMapRun(input([web.member, api.member], agentFor));
    await started.promise;
    cancelWorkspaceMapRun(WORKSPACE);
    const snapshot = await settled();
    expect(snapshot.members.map(({ status }) => status)).toEqual(["cancelled", "cancelled"]);
    blocked.resolve(createFakeAgent({ respond: answer(proposal("browse")) }));
    await new Promise((resolve) => setImmediate(resolve));
    expect(agentFor).toHaveBeenCalledTimes(1);
    expect(getMapRun(web.root)).toBeNull();
    expect(getMapRun(api.root)).toBeNull();
  });

  it("preserves a finished proposal when cancellation interrupts its pending progress poll", async () => {
    const web = await member("web", id("A"));
    const api = await member("api", id("B"));
    const blocked = Promise.withResolvers<void>();
    startWorkspaceMapRun({
      ...input([web.member, api.member], async () => createFakeAgent({ respond: answer(proposal("browse")) })),
      sleep: () => blocked.promise,
    });
    for (let attempt = 0; attempt < 200 && getMapRun(web.root)?.phase !== "complete"; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(getMapRun(web.root)?.phase).toBe("complete");
    cancelWorkspaceMapRun(WORKSPACE);
    const snapshot = await settled();
    blocked.resolve();
    expect(snapshot.members.map(({ status }) => status)).toEqual(["review", "cancelled"]);
    expect(getMapRun(api.root)).toBeNull();
    expect(await mapOrNull(web)).toBeNull();
  });

  it("refuses a hand-over to a Feature the brief did not list", async () => {
    const web = await member("web", id("A"));
    const api = await member("api", id("B"));
    const browse = proposal("browse");
    browse.features[0]!.handsOverTo = [{ project: id("B"), feature: id("F") }];
    const prompts: string[] = [];
    const webAgent = createFakeAgent({
      respond: (prompt) => {
        prompts.push(prompt);
        return answer(prompts.length === 1 ? browse : proposal("browse"));
      },
    });
    startWorkspaceMapRun(
      input([web.member, api.member], async (target) =>
        target.cwd === web.root ? webAgent : createFakeAgent({ respond: answer(proposal("pay")) }),
      ),
    );
    await settled();

    // The retry is told what was wrong, and its answer without the hand-over is what the review shows.
    expect(prompts[1]).toContain("no other project of this Workspace lists a Feature");
    expect(getMapRun(web.root)?.proposal?.draft.features.at(-1)?.handsOverTo).toEqual([]);
  });

  it("stops at a cancel: the member in flight is cancelled, the rest never start, and no map changes", async () => {
    const web = await member("web", id("A"));
    const api = await member("api", id("B"));
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    const agentFor = async (target: WikiTarget): Promise<Agent> => {
      const inner = createFakeAgent({ respond: answer(proposal("browse")) });
      if (target.cwd !== web.root) return inner;
      return {
        ...inner,
        invoke: async (prompt, opts) => {
          await gate;
          return inner.invoke(prompt, opts);
        },
      };
    };
    startWorkspaceMapRun(input([web.member, api.member], agentFor));
    for (let i = 0; i < 200 && getWorkspaceMapRun(WORKSPACE)?.members[0]?.status !== "running"; i++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }

    cancelWorkspaceMapRun(WORKSPACE);
    release();
    const snapshot = await settled();

    expect(snapshot.phase).toBe("cancelled");
    expect(snapshot.members.map((m) => m.status)).toEqual(["cancelled", "cancelled"]);
    expect(getMapRun(api.root)).toBeNull();
    expect(await mapOrNull(web)).toBeNull();
  });
});
