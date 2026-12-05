import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Agent } from "@/lib/agents/agent";
import type { ResolvedMember } from "@/lib/projects/workspaces";
import { isRunInFlight } from "@/lib/runs/run-model";
import { loadFeatureMap } from "@/lib/wiki/feature-map/load";
import { featureMapPath } from "@/lib/wiki/store/layout";
import type { WikiTarget } from "@/lib/wiki/store/target";
import { createFakeAgent } from "@/test/agents";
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
    clearWorkspaceMapRuns(WORKSPACE);
    for (const fixture of fixtures) clearMapRuns(fixture.root);
    await rm(base, { recursive: true, force: true });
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

  it("gives the Agent the other members' Features, with the ids a hand-over to them names", async () => {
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

    const prompts: string[] = [];
    const browse = proposal("browse");
    browse.features[0]!.handsOverTo = [{ project: id("B"), feature: pay }];
    const webAgent = createFakeAgent({
      respond: (prompt) => {
        prompts.push(prompt);
        return answer(browse);
      },
    });
    startWorkspaceMapRun(input([web.member, api.member], async (target) => (target.cwd === web.root ? webAgent : apiAgent)));
    await settled();

    expect(prompts[0]).toContain("## Other projects in this Workspace");
    expect(prompts[0]).toContain("### api");
    expect(prompts[0]).toContain(`Project id: ${id("B")}`);
    expect(prompts[0]).toContain(`- ${pay} — Do pay: Get pay done.`);
    // The web member's proposal hands over to the api member's Feature, named as the brief listed it.
    const review = getMapRun(web.root)?.proposal;
    expect(review?.draft.features.at(-1)?.handsOverTo).toEqual([{ projectId: id("B"), featureId: pay }]);
    expect(review?.diff.features.at(-1)).toMatchObject({ links: ["Hands over to “Do pay (api)” in another project"] });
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
