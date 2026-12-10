import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { newFeatureId } from "@/lib/wiki/feature-map/id";
import type { ReferenceAnchor } from "@/lib/wiki/page/schema";
import type { ProjectId } from "@/lib/wiki/placement/policy";
import { testFeature, testMap } from "@/test/feature-map";
import { scratchDir } from "@/test/scratch-dir";
import { readApiCalls } from "./api-calls";
import { readCallSites } from "./call-coverage";
import type { ConnectionVerdicts } from "./connection-drift-model";
import type { Connection, ConnectionId } from "./workspace-map-file";
import { workspaceMapModel, type MapMember } from "./workspace-map";

const W = newFeatureId() as string as ProjectId;
const A = newFeatureId() as string as ProjectId;
const C1 = "01M9EX00000000000000000C01" as ConnectionId;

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

  /**
   * `web`'s "Log in" (citing `src/login.ts`) calls `api`'s "Issue a session"
   * (citing `app/main.py`), and an approved, Fresh `calls` Connection joins
   * them citing `cited` in each.
   */
  async function sitesFor(login: string, cited: { web: string; api: string }) {
    const web = await checkout("web", { "src/login.ts": login });
    const api = await checkout("api", {
      "app/main.py": 'from fastapi import FastAPI\napp = FastAPI()\n\n@app.post(\n    "/api/session"\n)\ndef create_session():\n    return {}\n',
    });
    const logIn = testFeature("Log in", { files: ["src/login.ts"] });
    const session = testFeature("Issue a session", { files: ["app/main.py"] });
    const members: MapMember[] = [
      { identity: "/web", name: "web", projectId: W, note: null, map: testMap([logIn]), cwd: web },
      { identity: "/api", name: "api", projectId: A, note: null, map: testMap([session]), cwd: api },
    ];
    const resolved = [web, api].map((path, index) => ({
      identity: members[index]!.identity,
      project: { path, name: members[index]!.name } as never,
    }));
    const { calls } = await readApiCalls(resolved);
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
    const sitesOf = await readCallSites(model);
    return model.calls.flatMap((call) => call.evidence.map((evidence) => sitesOf(evidence)));
  }

  it("sites a request in its function and a FastAPI route at its handler and its decorator", async () => {
    const sites = await sitesFor('export const logIn = () => fetch("/api/session", { method: "POST" });\n', {
      web: "src/login.ts",
      api: "app/main.py",
    });
    expect(sites).toEqual([
      {
        request: [{ kind: "symbol", path: "src/login.ts", symbol: "logIn" }],
        route: [
          { kind: "symbol", path: "app/main.py", symbol: "create_session" },
          { kind: "lines", path: "app/main.py", lines: [4, 6] },
        ] satisfies ReferenceAnchor[],
      },
    ]);
  });

  it("sites a request outside every function at its lines", async () => {
    const sites = await sitesFor('void fetch("/api/session", { method: "POST" });\n', { web: "src/login.ts", api: "app/main.py" });
    expect(sites[0]?.request).toEqual([{ kind: "lines", path: "src/login.ts", lines: [1, 1] }]);
  });

  it("leaves two requests on one line unsited: which one a citation names is a guess", async () => {
    const sites = await sitesFor(
      'export const twice = () => [fetch("/api/session", { method: "POST" }), fetch("/api/session", { method: "POST" })];\n',
      { web: "src/login.ts", api: "app/main.py" },
    );
    expect(sites.length).toBeGreaterThan(0);
    expect(sites.every((site) => site === null)).toBe(true);
  });

  it("reads no file the Connection does not cite by that exact path", async () => {
    const sites = await sitesFor('export const logIn = () => fetch("/api/session", { method: "POST" });\n', {
      web: "SRC/Login.ts",
      api: "app/main.py",
    });
    expect(sites).toEqual([null]);
  });
});
