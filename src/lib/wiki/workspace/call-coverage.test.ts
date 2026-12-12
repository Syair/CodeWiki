import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MAX_FILE_CACHE_ENTRIES, readProjectFileCached } from "@/lib/code/read-source";
import { newFeatureId } from "@/lib/wiki/feature-map/id";
import type { ReferenceAnchor } from "@/lib/wiki/page/schema";
import type { ProjectId } from "@/lib/wiki/placement/policy";
import { testFeature, testMap } from "@/test/feature-map";
import { scratchDir } from "@/test/scratch-dir";
import { readApiCalls } from "./api-calls";
import { JudgedFiles, readCallSites } from "./call-coverage";
import type { ConnectionVerdicts } from "./connection-drift-model";
import { readHttpSurface, readSourceSurface, SCAN_LIMITS } from "./http-routes";
import type { Connection, ConnectionId } from "./workspace-map-file";
import { workspaceMapModel, type MapMember } from "./workspace-map";

const W = newFeatureId() as string as ProjectId;
const A = newFeatureId() as string as ProjectId;
const C1 = "01M9EX00000000000000000C01" as ConnectionId;
const ROUTE = 'from fastapi import FastAPI\napp = FastAPI()\n\n@app.post(\n    "/api/session"\n)\ndef create_session():\n    return {}\n';
const LOG_IN = 'export const logIn = () => fetch("/api/session", { method: "POST" });\n';

describe("readCallSites", () => {
  let scratch: string;

  beforeEach(async () => {
    scratch = await scratchDir("codewiki-call-coverage-");
  });

  afterEach(async () => {
    await rm(scratch, { recursive: true, force: true });
  });

  async function checkout(name: string, files: Record<string, string>) {
    const root = join(scratch, name);
    for (const [file, text] of Object.entries(files)) {
      await mkdir(dirname(join(root, file)), { recursive: true });
      await writeFile(join(root, file), text);
    }
    return root;
  }

  /** The cache a judge of `paths` in `cwd` leaves behind: each file read once, as Drift reads it. */
  async function judged(cwd: string, paths: readonly string[]): Promise<JudgedFiles> {
    const files = new JudgedFiles();
    for (const path of paths) await readProjectFileCached(cwd, path, files);
    return files;
  }

  type Setup = {
    login: string;
    boundWeb?: boolean;
    cited?: { web: string; api: string };
    /** Members beside `web` and `api`, such as a second checkout with `web`'s Project id. */
    others?: (roots: { web: string; api: string }) => MapMember[];
    /** Runs between the map's read of the calls and the judge's read of the files. */
    beforeJudging?: (roots: { web: string; api: string }) => Promise<void>;
    /** Runs between judging and siting. */
    afterJudging?: (roots: { web: string; api: string }) => Promise<void>;
    judge?: (roots: { web: string; api: string }) => Promise<Map<string, JudgedFiles>>;
  };

  /**
   * `web`'s "Log in" (citing `src/login.ts`) calls `api`'s "Issue a session"
   * (citing `app/main.py`), and an approved, Fresh `calls` Connection joins
   * them citing `cited` in each. The sites of each request, in the map's order.
   */
  async function sitesFor({ login, boundWeb, cited = { web: "src/login.ts", api: "app/main.py" }, others, beforeJudging, afterJudging, judge }: Setup) {
    const roots = { web: await checkout("web", { "src/login.ts": login }), api: await checkout("api", { "app/main.py": ROUTE }) };
    const logIn = testFeature("Log in", { files: ["src/login.ts"] });
    const session = testFeature("Issue a session", { files: ["app/main.py"] });
    const members: MapMember[] = [
      { identity: "/web", name: "web", projectId: W, note: null, map: testMap([logIn]), cwd: roots.web,
        checkout: boundWeb ? "web-checkout" : null },
      { identity: "/api", name: "api", projectId: A, note: null, map: testMap([session]), cwd: roots.api },
      ...(others?.(roots) ?? []),
    ];
    const resolved = members.map((member) => ({ identity: member.identity, project: { path: member.cwd!, name: member.name } as never }));
    // As the map reads them: with the fingerprint of every file the text reader read.
    const scanned = new Map<string, Map<string, string>>();
    const { calls } = await readApiCalls(resolved, (root) => {
      const fingerprints = new Map<string, string>();
      scanned.set(root, fingerprints);
      return readHttpSurface(root, { onScannedFile: (file, fingerprint) => fingerprints.set(file, fingerprint) });
    });
    await beforeJudging?.(roots);
    const snapshots =
      (await judge?.(roots)) ??
      new Map([
        [roots.web, await judged(roots.web, [cited.web])],
        [roots.api, await judged(roots.api, [cited.api])],
      ]);
    await afterJudging?.(roots);
    const connection: Connection = {
      connectionId: C1,
      from: { kind: "feature", projectId: W, featureId: logIn.featureId },
      to: { kind: "feature", projectId: A, featureId: session.featureId },
      verb: "calls",
      note: "",
      evidence: [
        { projectId: W, reference: { kind: "file", path: cited.web }, capture: { state: "uncaptured" } },
        { projectId: A, reference: { kind: "file", path: cited.api }, capture: { state: "uncaptured" } },
      ],
    };
    const verdicts = { [C1]: { state: "fresh", evidence: [] } } as unknown as ConnectionVerdicts;
    const model = workspaceMapModel(members, calls, { connections: [connection], verdicts });
    const sitesOf = await readCallSites(
      model,
      (cwd) => snapshots.get(cwd),
      (identity) => scanned.get(members.find((member) => member.identity === identity)!.cwd!),
    );
    return model.calls.flatMap((call) => call.evidence.map((evidence) => sitesOf(evidence)));
  }

  const logInSites = {
    request: [{ kind: "symbol", path: "src/login.ts", symbol: "logIn" }],
    route: [
      { kind: "symbol", path: "app/main.py", symbol: "create_session" },
      { kind: "lines", path: "app/main.py", lines: [4, 6] },
    ] satisfies ReferenceAnchor[],
  };

  it("sites a request in its function and a FastAPI route at its handler and its decorator", async () => {
    expect(await sitesFor({ login: LOG_IN })).toEqual([logInSites]);
  });

  it("sites a request outside every function at its lines", async () => {
    const sites = await sitesFor({ login: 'void fetch("/api/session", { method: "POST" });\n' });
    expect(sites[0]?.request).toEqual([{ kind: "lines", path: "src/login.ts", lines: [1, 1] }]);
  });

  it("reads no file the Connection does not cite by that exact path", async () => {
    expect(await sitesFor({ login: LOG_IN, cited: { web: "SRC/Login.ts", api: "app/main.py" } })).toEqual([null]);
  });

  // Review of PR #208, finding 2: a cited symbol must name one request.
  it("sites neither of two requests one cited function makes, on separate lines or on one", async () => {
    const lines = await sitesFor({
      login: [
        "export const checkout = async () => {",
        '  await fetch("https://orders.example/api/session", { method: "POST" });',
        '  await fetch("https://other.example/api/session", { method: "POST" });',
        "};",
        "",
      ].join("\n"),
    });
    expect(lines).toHaveLength(2);
    expect(lines).toEqual([null, null]);

    const oneLine = await sitesFor({
      login: 'export const both = () => [fetch("/api/session", { method: "POST" }), fetch("/api/sessions", { method: "POST" })];\n',
    });
    expect(oneLine.length).toBeGreaterThan(0);
    expect(oneLine.every((site) => site === null)).toBe(true);
  });

  // Review of PR #208, finding 3: a lookalike only the text reader sees.
  it("sites neither a request nor its commented-out lookalike on the same line", async () => {
    const sites = await sitesFor({
      login: 'export const logIn = () => fetch("/api/session", { method: "POST" }) /* fetch("/api/session", { method: "POST" }) */;\n',
    });
    expect(sites).toHaveLength(2);
    expect(sites).toEqual([null, null]);
  });

  it("sites nothing the syntax reader places elsewhere than the text reader", async () => {
    // A request through `window.fetch` starts at `window` for the syntax reader and at `fetch` for the text reader.
    expect(await sitesFor({ login: 'export const logIn = () => window.fetch("/api/session", { method: "POST" });\n' })).toEqual([null]);
  });

  // Review of PR #208, finding 1: two checkouts of one project.
  it("projects no unbound twin and still refuses to fold a shared Project id when one copy is drawn", async () => {
    const twin = (roots: { web: string }): MapMember[] => [
      { identity: "/web-copy", name: "web copy", projectId: W, note: null, map: null, cwd: roots.web },
    ];
    expect(await sitesFor({ login: LOG_IN, others: twin })).toEqual([]);
    expect(await sitesFor({ login: LOG_IN, others: twin, boundWeb: true })).toEqual([null]);
  });

  it("sites nothing in a checkout whose cited files were not judged there", async () => {
    const sites = await sitesFor({
      login: LOG_IN,
      judge: async (roots) => new Map([[roots.api, await judged(roots.api, ["app/main.py"])]]),
    });
    expect(sites).toEqual([null]);
  });

  // Review of PR #208, finding 4: the fold is sited on the text the verdict was judged on.
  it("sites the text the verdict was judged on, never the file as a later save left it", async () => {
    const saved = await sitesFor({
      login: LOG_IN,
      afterJudging: async ({ web }) => {
        // A save after judging adds a second request inside the cited function.
        await writeFile(join(web, "src/login.ts"), 'export const logIn = () => { fetch("/api/session", { method: "POST" }); fetch("/x"); };\n');
      },
    });
    expect(saved).toEqual([logInSites]);
    const gone = await sitesFor({ login: LOG_IN, afterJudging: ({ web }) => rm(join(web, "src/login.ts")) });
    expect(gone).toEqual([logInSites]);
  });

  it("sites nothing when the judged text no longer holds the request where the map read it", async () => {
    const sites = await sitesFor({
      login: LOG_IN,
      beforeJudging: ({ web }) => writeFile(join(web, "src/login.ts"), `// moved\n${LOG_IN}`),
    });
    expect(sites).toEqual([null]);
  });

  // Review of PR #208, finding 5: no read of its own, and the scan's bound on what it parses.
  it("sites nothing in a judged file over the scan's bound, and reads none itself", async () => {
    const big = `${LOG_IN}// ${"x".repeat(SCAN_LIMITS.bytes)}\n`;
    const sites = await sitesFor({
      login: LOG_IN,
      // The judge reads the file grown past the scan's bound; the map read it before it grew.
      beforeJudging: ({ web }) => writeFile(join(web, "src/login.ts"), big),
    });
    expect(sites).toEqual([null]);
    expect(await readSourceSurface("src/login.ts", big)).toBeNull();
    expect(await readSourceSurface("src/login.ts", LOG_IN)).not.toBeNull();
  });

  // Verification of PR #208, finding 1: the map read one request, and the judge another at the same offset.
  it("sites nothing when the file the map read changed before judging, even back to code a capture matches", async () => {
    const other = 'export const logIn = () => fetch("https://others.example/api/session", { method: "POST" });\n';
    const orders = 'export const logIn = () => fetch("https://orders.example/api/session", { method: "POST" });\n';
    expect(other.length).toBe(orders.length);
    const sites = await sitesFor({ login: other, beforeJudging: ({ web }) => writeFile(join(web, "src/login.ts"), orders) });
    expect(sites).toEqual([null]);
    // Unchanged, the same request is sited: the refusal is the changed bytes alone.
    expect(await sitesFor({ login: orders })).toEqual([logInSites]);
  });

  it("sites nothing when the route's file changed between the map's read and the judge's", async () => {
    const sites = await sitesFor({
      login: LOG_IN,
      beforeJudging: ({ api }) => writeFile(join(api, "app/main.py"), ROUTE.replace("return {}", "return {'ok': 1}")),
    });
    expect(sites).toEqual([null]);
  });

  // Verification of PR #208, finding 2: a verdict on one read never vouches for another.
  it("sites nothing in a file the judge read twice, as when its cache let it go before a save and a second citation", async () => {
    const sites = await sitesFor({
      login: LOG_IN,
      judge: async ({ web, api }) => {
        const files = new JudgedFiles();
        await readProjectFileCached(web, "src/login.ts", files);
        // Enough other cited files to push the caller out of the cache.
        for (let index = 0; index < MAX_FILE_CACHE_ENTRIES; index++) {
          await writeFile(join(web, `other-${index}.ts`), `export const n = ${index};\n`);
          await readProjectFileCached(web, `other-${index}.ts`, files);
        }
        expect(files.has("src/login.ts")).toBe(false);
        await writeFile(join(web, "src/login.ts"), LOG_IN.replace("logIn = () =>", "logIn = async () =>"));
        await readProjectFileCached(web, "src/login.ts", files);
        expect(files.reads.get("src/login.ts")).toBe(2);
        return new Map([
          [web, files],
          [api, await judged(api, ["app/main.py"])],
        ]);
      },
    });
    expect(sites).toEqual([null]);
  });
});
