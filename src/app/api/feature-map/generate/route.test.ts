import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GitPort } from "@/lib/git";
import { PROJECT_ID_HEADER } from "@/lib/http/project-header";
import { addProject, setCurrentProject } from "@/lib/projects/registry";
import { isRunInFlight } from "@/lib/runs/run-model";
import type { ProjectId } from "@/lib/wiki/placement/policy";
import { establishProjectId } from "@/lib/wiki/publication/project-id";
import { featureMapPath, WIKI_DIR } from "@/lib/wiki/store/layout";
import { createFakeAgent } from "@/test/agents";
import { scratchDir } from "@/test/scratch-dir";
import { stampingGit } from "@/test/stamping-git";

const SOURCE: Record<string, string> = {
  "README.md": "# Small app\n",
  "src/search.ts": "export function searchWiki(query: string) { return query; }\n",
};

const mocks = vi.hoisted(() => ({
  agent: null as unknown,
  gits: new Map<string, unknown>(),
}));

vi.mock("@/lib/wiki/operations/project-agent", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/wiki/operations/project-agent")>()),
  requireProjectAgent: async () => mocks.agent,
}));
// The route has no seam for git, so the system port answers for whichever
// scratch project a call names, as a clone of that project would.
vi.mock("@/lib/git", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/git")>();
  const systemGit = new Proxy(
    {},
    {
      get: (_target, method: string) => (cwd: string, ...args: unknown[]) => {
        const git = mocks.gits.get(cwd) as Record<string, (...all: unknown[]) => unknown> | undefined;
        if (!git) throw new Error(`no fake git for ${cwd}`);
        return git[method](cwd, ...args);
      },
    },
  ) as GitPort;
  return { ...actual, systemGit };
});

const { POST, GET, DELETE } = await import("./route");
const { POST: decide } = await import("./decision/route");
const { clearMapRuns } = await import("@/lib/wiki/map-generation/map-run");

const PROPOSAL = {
  appScope: "A small app with a search.",
  checkedScope: [],
  unknowns: [],
  domains: [],
  features: [
    {
      key: "search",
      name: "Search the wiki",
      userGoal: "Find a Page by what it says.",
      actor: "A reader",
      expectedOutcome: "The matching Pages are listed.",
      boundary: "Searching only.",
      nonGoals: [],
      domain: null,
      evidence: [{ path: "src/search.ts", symbol: "searchWiki" }],
      pages: [],
      pagesToWrite: [],
      stateChart: { applicability: "not-applicable", reason: "A single read." },
    },
  ],
  judgments: [],
  corrections: [],
};

/**
 * A real registry in a scratch home, as `preamble.test.ts` has it. The
 * subject is which project a Feature map write lands in.
 */
describe("/api/feature-map/generate", () => {
  let scratch: string;
  let work: string;

  type Project = { path: string; wikiDir: string; id: ProjectId };

  async function project(name: string): Promise<Project> {
    const path = join(work, name);
    const wikiDir = join(path, WIKI_DIR);
    await mkdir(wikiDir, { recursive: true });
    for (const [file, text] of Object.entries(SOURCE)) {
      const target = join(path, ...file.split("/"));
      await mkdir(join(target, ".."), { recursive: true });
      await writeFile(target, text, "utf8");
    }
    const minted = await establishProjectId(wikiDir, { authority: "human", request: { kind: "init" } });
    if (minted.status !== "minted") throw new Error(`expected a mint, got ${minted.status}`);
    // The registry stores its own spelling of the path, which is the one a request resolves to.
    const registered = (await addProject({ path })).path;
    mocks.gits.set(registered, stampingGit({ cwd: registered, files: Object.keys(SOURCE), dirtyFiles: [] }).git);
    return { path: registered, wikiDir: join(registered, WIKI_DIR), id: minted.id };
  }

  const request = (url: string, method: string, body: unknown, named?: Project) =>
    new Request(`http://localhost${url}`, {
      method,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      headers: {
        "content-type": "application/json",
        ...(named ? { [PROJECT_ID_HEADER]: named.id } : {}),
      },
    });

  const start = (trigger: string, named?: Project) =>
    POST(request("/api/feature-map/generate", "POST", { agentId: "fake", trigger }, named));

  async function settled(named: Project): Promise<{ id: string; phase: string; proposal: unknown; baseRevision: string }> {
    for (let i = 0; i < 400; i++) {
      const read = await GET(request("/api/feature-map/generate", "GET", undefined, named));
      const { run } = (await read.json()) as { run: { id: string; phase: string; proposal: unknown; baseRevision: string } | null };
      if (run && !isRunInFlight(run.phase as never)) return run;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error("the run did not settle");
  }

  const mapOf = (target: Project) => readFile(featureMapPath(target.wikiDir), "utf8").catch(() => null);

  beforeEach(async () => {
    scratch = await scratchDir("codewiki-map-route-");
    const home = join(scratch, "home");
    work = join(scratch, "work");
    await mkdir(home);
    await mkdir(work);
    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);
    vi.stubEnv("CODEWIKI_TARGET", join(scratch, "no-such-project"));
    vi.stubEnv("CODEWIKI_WIKI_DIR", undefined);
    mocks.agent = createFakeAgent({ respond: "```json\n" + JSON.stringify(PROPOSAL) + "\n```\n" });
  });

  afterEach(async () => {
    clearMapRuns();
    mocks.gits.clear();
    vi.unstubAllEnvs();
    await rm(scratch, { recursive: true, force: true });
  });

  it("writes the map of the project the request names, while another project is the current one", async () => {
    const a = await project("a");
    const b = await project("b");
    await setCurrentProject(b.path);

    expect((await start("bootstrap", a)).status).toBe(202);
    const run = await settled(a);
    expect(run).toMatchObject({ phase: "complete" });
    // The run rests at its review: neither project has a map yet.
    expect(await mapOf(a)).toBeNull();

    const approved = await decide(
      request("/api/feature-map/generate/decision", "POST", { decision: "approve", runId: run.id, revision: run.baseRevision }, a),
    );
    expect(approved.status).toBe(200);
    expect(await approved.json()).toMatchObject({ changed: true, features: 1, added: 1, captured: 1 });

    expect(await mapOf(a)).toContain("Search the wiki");
    expect(await mapOf(b)).toBeNull();
    // The current project never had a run of its own.
    const other = await GET(request("/api/feature-map/generate", "GET", undefined, b));
    expect(await other.json()).toEqual({ run: null });
  });

  it("refuses Discovery on a wiki with no Pages before any Agent is resolved", async () => {
    const a = await project("a");
    const refused = await start("discovery", a);
    expect(refused.status).toBe(409);
    expect(((await refused.json()) as { error: string }).error).toContain("generated by the bootstrap step");
    expect((mocks.agent as { calls: unknown[] }).calls).toHaveLength(0);
  });

  it("answers a decision about a run that is not there, and writes nothing", async () => {
    const a = await project("a");
    const missing = await decide(
      request("/api/feature-map/generate/decision", "POST", { decision: "approve", runId: "nope", revision: "none" }, a),
    );
    expect(missing.status).toBe(404);
    expect(await mapOf(a)).toBeNull();
  });

  it("discards a proposal, which leaves no map and no run", async () => {
    const a = await project("a");
    await start("bootstrap", a);
    const run = await settled(a);

    const discarded = await decide(
      request("/api/feature-map/generate/decision", "POST", { decision: "discard", runId: run.id }, a),
    );
    expect(await discarded.json()).toEqual({ discarded: true });
    const repeated = await decide(
      request("/api/feature-map/generate/decision", "POST", { decision: "discard", runId: run.id }, a),
    );
    expect(repeated.status).toBe(409);
    expect(await mapOf(a)).toBeNull();
    const read = await GET(request("/api/feature-map/generate", "GET", undefined, a));
    expect(await read.json()).toEqual({ run: null });
  });

  it("only reads and cancels the run the reviewer is following", async () => {
    const a = await project("a");
    const { id } = await (await start("bootstrap", a)).json();
    const url = "/api/feature-map/generate";
    const old = url + "?runId=earlier";
    expect(await (await GET(request(old, "GET", undefined, a))).json()).toEqual({ run: null });
    expect((await DELETE(request(url, "DELETE", undefined, a))).status).toBe(400);
    expect(await (await DELETE(request(old, "DELETE", undefined, a))).json()).toEqual({ run: null });
    const cancelled = await DELETE(request(url + "?runId=" + id, "DELETE", undefined, a));
    expect(cancelled.status).toBe(200);
    expect((await cancelled.json()).run.id).toBe(id);
    await settled(a);
    expect(await mapOf(a)).toBeNull();
  });
});
