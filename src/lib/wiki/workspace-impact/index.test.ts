import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { build } from "esbuild";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { contentHash } from "@/lib/code/hash";
import { addProject } from "@/lib/projects/registry";
import { createWorkspace, updateWorkspace, type Workspace } from "@/lib/projects/workspaces";
import { pathIdentity } from "@/lib/util/path";
import { serializeFeatureMap } from "@/lib/wiki/feature-map/serialize";
import type { Feature } from "@/lib/wiki/feature-map/schema";
import { parseProjectId } from "@/lib/wiki/placement/policy";
import { featureMapPath, wikiPolicyPath, WIKI_DIR } from "@/lib/wiki/store/layout";
import { ConnectionIdSchema, serializeWorkspaceMap, type WorkspaceMapFile } from "@/lib/wiki/workspace/workspace-map-file";
import { workspaceMapPath } from "@/lib/wiki/workspace/workspace-map-store";
import { testFeature, testMap } from "@/test/feature-map";
import { scratchDir } from "@/test/scratch-dir";
import { parseImpactDiff } from "./diff";
import {
  explainWorkspaceImpact, summarizeWorkspaceImpact, WorkspaceImpactDetailSchema, WorkspaceImpactSummarySchema,
  workspaceImpactMemberId, type WorkspaceImpactRequest, type WorkspaceImpactSummary,
} from "./index";

const exec = promisify(execFile);
const git = async (cwd: string, ...args: string[]) => (await exec("git", [
  "-c", "user.email=impact@example.test", "-c", "user.name=Impact", "-c", "commit.gpgsign=false", "-c", "core.autocrlf=false", ...args,
], { cwd })).stdout.trimEnd();
const projectId = (serial: number) => parseProjectId(String(serial).padStart(26, "0"))!;
let root: string;
let childDir: string | undefined;
const routeFile = "app/api/orders/route.ts";
const route = "export function GET() { return new Response('version-one'); }\n";
const changedRoute = route.replace("version-one", "version-two");
const caller = 'export function load() {\n  return Promise.all([fetch("/api/orders"), fetch("/api/orders")]);\n}\n';
const wsId = (workspace: Workspace, member: { identity: string }) => workspaceImpactMemberId(workspace.id, member.identity);

beforeEach(async () => {
  root = await scratchDir("codewiki-workspace-impact-");
  const user = join(root, "home");
  await mkdir(user);
  vi.stubEnv("HOME", user);
  vi.stubEnv("USERPROFILE", user);
  vi.stubEnv("CODEWIKI_TARGET", join(root, "unregistered"));
});
afterEach(async () => {
  vi.unstubAllEnvs();
  if (childDir) await rm(childDir, { recursive: true, force: true });
  childDir = undefined;
  await rm(root, { recursive: true, force: true });
});

async function write(path: string, text: string | Uint8Array) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, text);
}

async function checkout(name: string, serial: number, files: Record<string, string>, features: Feature[] | null = []) {
  const path = join(root, name);
  const wiki = join(path, WIKI_DIR);
  const pid = projectId(serial);
  await write(join(path, ".gitignore"), WIKI_DIR + "/\n");
  for (const [file, source] of Object.entries(files)) await write(join(path, file), source);
  await write(wikiPolicyPath(wiki), JSON.stringify({ project: { id: pid } }));
  if (features) await write(featureMapPath(wiki), serializeFeatureMap(testMap(features)));
  await git(path, "init", "-b", "main");
  await git(path, "add", "-A");
  await git(path, "commit", "-m", "Initial");
  const head = await git(path, "rev-parse", "HEAD");
  await addProject({ path });
  return { path, wiki, projectId: pid, head, identity: pathIdentity(await realpath(path)) };
}

async function fixture(withThird = false) {
  const providerFeature = testFeature("Order endpoint", { files: [routeFile] });
  providerFeature.evidence[0].reference = { kind: "symbol", path: routeFile, symbol: "GET" };
  const clientFeature = testFeature("Load orders", { files: ["client.ts"] });
  clientFeature.evidence[0].reference = { kind: "symbol", path: "client.ts", symbol: "load" };
  const api = await checkout("api", 1, {
    [routeFile]: route, "package.json": '{"name":"@demo/api","dependencies":{"@demo/web":"workspace:*"}}',
  }, [providerFeature]);
  const web = await checkout("web", 2, {
    "client.ts": caller, "package.json": '{"name":"@demo/web","dependencies":{"@demo/api":"https://secret.invalid/private"}}',
  }, [clientFeature]);
  const third = withThird ? await checkout("isolated", 3, { "package.json": '{"name":"unrelated"}' }) : null;
  const workspace = await createWorkspace({ name: "Orders", location: join(root, "workspace"),
    members: [web.path, api.path, ...(third ? [third.path] : [])] });
  const workspaceMap = workspaceMapPath(workspace.location!);
  const request: WorkspaceImpactRequest = {
    version: 1, workspaceId: workspace.id, member: api.projectId,
    input: { kind: "seeds", seeds: [{ kind: "file", path: routeFile }] },
  };
  return { workspace, workspaceMap, request, api, web, third, providerFeature, clientFeature };
}

function detail(summary: WorkspaceImpactSummary, ids = summary.items.map(({ id }) => id)) {
  expect(summary.context).not.toBeNull();
  return { version: 1, workspaceId: summary.workspaceId, context: summary.context!, ids };
}

describe("Workspace impact operation", () => {
  it("finds direct Features, reverse package and HTTP consumers, distinct observations, cycles and an isolated member", async () => {
    const { request, workspace, api, web, third, clientFeature, providerFeature } = await fixture(true);
    await write(join(api.wiki, "orders.mdx"), `---\ntitle: Orders\ntype: module\ngenerated_at_sha: ${api.head}\nreferences:\n  - kind: file\n    path: ${routeFile}\n---\nOrders.\n`);
    const summary = WorkspaceImpactSummarySchema.parse(await summarizeWorkspaceImpact(request));
    const apiId = wsId(workspace, api);
    const webId = wsId(workspace, web);
    expect(summary.items).toEqual(expect.arrayContaining([
      expect.objectContaining({ reach: "direct", target: expect.objectContaining({ memberId: apiId, path: routeFile }) }),
      expect.objectContaining({ reach: "direct", target: expect.objectContaining({ featureId: providerFeature.featureId }) }),
      expect.objectContaining({ reach: "direct", target: expect.objectContaining({ page: "orders" }) }),
      expect.objectContaining({ reach: "expanded", target: expect.objectContaining({ memberId: webId, kind: "member" }) }),
    ]));
    const reached = summary.items.filter(({ target }) => target.featureId === clientFeature.featureId);
    expect(reached).toHaveLength(1);
    expect(reached[0].paths.length).toBeGreaterThanOrEqual(2);
    expect(summary.evidence.filter(({ kind }) => kind === "http-observation").length).toBeGreaterThanOrEqual(2);
    expect(summary.items.some(({ target }) => target.memberId === wsId(workspace, third!))).toBe(false);
    expect(summary.items.some(({ target }) => target.kind === "member" && target.memberId === apiId)).toBe(false);
    const expanded = WorkspaceImpactDetailSchema.parse(await explainWorkspaceImpact(detail(summary)));
    expect(expanded.evidence.map(({ kind }) => kind)).toContain("package-dependency");
    expect(expanded.paths.filter(({ itemId }) => itemId === reached[0].id).length).toBeGreaterThanOrEqual(2);
    const ids = new Set(expanded.evidence.map(({ id }) => id));
    expect(expanded.paths.every(({ evidenceIds }) => evidenceIds.every((id) => ids.has(id)))).toBe(true);
    expect(JSON.stringify([summary, expanded])).not.toMatch(/version-one|secret\.invalid|Promise\.all/);
    for (const { paths } of summary.items) expect(new Set(paths.map((path) => path.join())).size).toBe(paths.length);
  });

  it("keeps changed Connection captures and user Hand-overs as separate review-only paths", async () => {
    const { request, workspaceMap, api, web, providerFeature, clientFeature } = await fixture();
    const from = { projectId: api.projectId, featureId: providerFeature.featureId };
    const to = { projectId: web.projectId, featureId: clientFeature.featureId };
    const stored: WorkspaceMapFile = {
      schemaVersion: 4, externals: [],
      connections: [{
        connectionId: ConnectionIdSchema.parse(projectId(22)), verb: "triggers", note: "private note",
        from: { kind: "feature", ...from }, to: { kind: "feature", ...to },
        evidence: [{
          projectId: api.projectId, reference: { kind: "file", path: routeFile },
          capture: { state: "captured", snapshot: { commit: api.head, clean: true },
            contentHash: contentHash(route), capturedAt: "2026-12-01T00:00:00.000Z" },
        }],
      }],
      handOvers: [{ from, to, unverified: true }],
    };
    await write(workspaceMap, serializeWorkspaceMap(stored));
    const before = await readFile(workspaceMap);
    await write(join(api.path, routeFile), changedRoute);
    const summary = await summarizeWorkspaceImpact(request);
    expect(summary.members.find(({ projectId }) => projectId === api.projectId)?.revision).toMatchObject({ dirty: true, dirtyStatusHash: expect.any(String) });
    const expanded = await explainWorkspaceImpact(detail(summary, summary.evidence.filter(({ kind }) => kind === "connection" || kind === "hand-over").map(({ id }) => id)));
    expect(expanded.evidence).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "connection", freshness: "stale", review: "approved", effect: "review-only" }),
      expect.objectContaining({ kind: "hand-over", freshness: "none", review: "unverified", effect: "review-only" }),
    ]));
    expect(JSON.stringify(expanded)).not.toContain("private note");
    expect(await readFile(workspaceMap)).toEqual(before);
  });

  it("uses exact endpoint trees and names rename, deleted declaration, config, unsupported and historical gaps", async () => {
    const { api, request } = await fixture();
    await write(join(api.path, "old.ts"), "export const stable = 1;\nexport function removeMe() { return 1; }\n");
    await write(join(api.path, "gone.ts"), "export function deleted() { return 1; }\n");
    await git(api.path, "add", "--", "old.ts", "gone.ts");
    await git(api.path, "commit", "-m", "Establish baseline");
    const base = await git(api.path, "rev-parse", "HEAD");
    await git(api.path, "switch", "-c", "alternative");
    await write(join(api.path, "sibling-only.json"), "{}\n");
    await git(api.path, "add", "-A");
    await git(api.path, "commit", "-m", "Branch only");
    const comparisonBase = await git(api.path, "rev-parse", "HEAD");
    await git(api.path, "switch", "main");
    await rename(join(api.path, "old.ts"), join(api.path, "new.ts"));
    await rm(join(api.path, "gone.ts"));
    await write(join(api.path, "extra.lua"), "return 1\n");
    await write(join(api.path, "settings.yaml"), "enabled: true\n");
    await git(api.path, "add", "-A");
    await git(api.path, "commit", "-m", "Renamed and deleted");
    const head = await git(api.path, "rev-parse", "HEAD");
    await git(api.path, "switch", "--detach", base);
    const summary = await summarizeWorkspaceImpact({ ...request, input: { kind: "commits", base: "alternative", head: "main" } });
    expect(summary.input).toEqual({ kind: "commits", base: comparisonBase, head });
    const expanded = await explainWorkspaceImpact(detail(summary, summary.evidence.filter(({ kind }) => kind === "file-change").map(({ id }) => id)));
    expect(expanded.evidence).toEqual(expect.arrayContaining([
      expect.objectContaining({ change: { path: "new.ts", oldPath: "old.ts", status: "renamed" } }),
      expect.objectContaining({ change: { path: "gone.ts", status: "deleted" }, symbols: expect.objectContaining({ removed: ["deleted"] }) }),
      expect.objectContaining({ change: { path: "sibling-only.json", status: "deleted" } }),
    ]));
    expect(summary.coverage).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "requested-source-differs-from-current-checkout" }),
      expect.objectContaining({ code: "configuration-semantics-unmodeled", path: "settings.yaml" }),
      expect.objectContaining({ code: "no-symbol-grammar", path: "extra.lua" }),
    ]));
  });

  it("keeps duplicate Project ids and missing maps explicit and requires an explicit checkout", async () => {
    const api = await checkout("api", 1, { "code.ts": "export const x = 1;\n" });
    const duplicate = await checkout("api-copy", 1, { "code.ts": "export const x = 2;\n" }, null);
    const workspace = await createWorkspace({ name: "Ambiguous", members: [api.path, duplicate.path], location: join(root, "workspace") });
    const request = { version: 1, workspaceId: workspace.id, member: api.projectId, input: { kind: "seeds", seeds: [{ kind: "file", path: "code.ts" }] } };
    await expect(summarizeWorkspaceImpact(request)).rejects.toThrow("several Workspace checkouts");
    const summary = await summarizeWorkspaceImpact({ ...request, member: wsId(workspace, api) });
    expect(summary.members.every(({ checkout }) => checkout === "ambiguous")).toBe(true);
    expect(summary.coverage).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "feature-map-missing", memberId: wsId(workspace, duplicate) }),
      expect.objectContaining({ code: "ambiguous-project-checkout", memberId: wsId(workspace, api) }),
    ]));
    expect(summary.items.filter(({ reach }) => reach === "direct").every(({ target }) => target.memberId === wsId(workspace, api))).toBe(true);
  });

  it("keeps published IDs deterministic across Workspace member and seed order", async () => {
    const { request, workspace, web, api, providerFeature } = await fixture();
    const seeds = [{ kind: "file", path: routeFile }, { kind: "feature", featureId: providerFeature.featureId }] as const;
    const original = await summarizeWorkspaceImpact({ ...request, input: { kind: "seeds", seeds } });
    await updateWorkspace(workspace.id, { members: [api.path, web.path] });
    const reversed = await summarizeWorkspaceImpact({ ...request, input: { kind: "seeds", seeds: [...seeds].reverse() } });
    expect(original).toEqual(reversed);
  });

  it("names omitted scan, edge, depth and response coverage", async () => {
    const { request } = await fixture();
    const noScan = await summarizeWorkspaceImpact({ ...request, limits: { scanFiles: 0, scanEntries: 0 } });
    expect(noScan.coverage.some(({ status }) => status === "truncated")).toBe(true);
    const edge = await summarizeWorkspaceImpact({ ...request, limits: { edges: 0 } });
    expect(edge.coverage).toEqual(expect.arrayContaining([expect.objectContaining({ code: "edge-limit" })]));
    const depth = await summarizeWorkspaceImpact({ ...request, limits: { depth: 0, items: 1, summaryBytes: 12288, detailBytes: 1024 } });
    expect(depth.coverage).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "depth-limit" }), expect.objectContaining({ code: "item-or-summary-byte-limit" }),
    ]));
    expect(Buffer.byteLength(JSON.stringify(depth))).toBeLessThanOrEqual(12288);
    const expanded = await explainWorkspaceImpact(detail(depth));
    expect(Buffer.byteLength(JSON.stringify(expanded))).toBeLessThanOrEqual(1024);
  });

  it("reports cancellation and a deadline without issuing a context for unfinished evidence", async () => {
    const { request } = await fixture();
    const controller = new AbortController();
    controller.abort();
    const cancelled = await summarizeWorkspaceImpact(request, { signal: controller.signal });
    expect(cancelled).toMatchObject({ context: null, coverage: [{ status: "not-scanned", code: "analysis-cancelled" }] });
    const timed = await summarizeWorkspaceImpact({ ...request, limits: { timeMs: 1 } });
    expect(timed).toMatchObject({ context: null, coverage: [{ status: "truncated", code: "analysis-deadline" }] });
  });

  it("rejects traversal, option-shaped refs, out-of-Workspace members, fabricated IDs and junction escapes", async () => {
    const { api, request } = await fixture();
    const seed = (path: string) => ({ ...request, input: { kind: "seeds", seeds: [{ kind: "file", path }] } });
    await expect(summarizeWorkspaceImpact(seed("../web/client.ts"))).rejects.toThrow("canonical repository-relative");
    await expect(summarizeWorkspaceImpact(seed("a:stream"))).rejects.toThrow("canonical repository-relative");
    await expect(summarizeWorkspaceImpact({ ...request, member: projectId(999) })).rejects.toThrow("does not belong");
    await expect(summarizeWorkspaceImpact({ ...request, input: { kind: "commits", base: "--help", head: "HEAD" } })).rejects.toThrow();
    const external = join(root, "external");
    await write(join(external, "private.ts"), "private content");
    await symlink(external, join(api.path, "jump"), process.platform === "win32" ? "junction" : "dir");
    await expect(summarizeWorkspaceImpact(seed("jump/private.ts"))).rejects.toThrow("uses a link");
    await expect(summarizeWorkspaceImpact({ ...request, input: {
      kind: "diff", base: "HEAD", source: "external",
      diff: "diff --git a/jump/private.ts b/jump/private.ts\nold mode 100644\nnew mode 100755\n",
    } })).rejects.toThrow("uses a link");
    const summary = await summarizeWorkspaceImpact(request);
    await expect(explainWorkspaceImpact(detail(summary, ["ie_" + "0".repeat(64)]))).rejects.toThrow("was not issued");
    await expect(explainWorkspaceImpact({ ...detail(summary), workspaceId: "forged" })).rejects.toThrow("different Workspace");
    await expect(explainWorkspaceImpact({ ...detail(summary), context: { ...summary.context, analysisId: "ia_" + "0".repeat(64) } })).rejects.toThrow("missing, mismatched or evicted");
  });

  it("expands in separate processes and rejects exact-byte drift even when the source decodes identically", async () => {
    const { api, request } = await fixture();
    await write(join(api.path, "raw.ts"), Buffer.from([0x80]));
    childDir = await mkdtemp(resolve("node_modules", ".workspace-impact-test-"));
    const input = join(root, "input.json");
    const script = join(childDir, "run.mjs");
    await build({
      stdin: {
        contents: "import { readFile } from 'node:fs/promises'; import { summarizeWorkspaceImpact, explainWorkspaceImpact } from './src/lib/wiki/workspace-impact/index.ts'; " +
          "const input = JSON.parse(await readFile(process.argv[3], 'utf8')); " +
          "try { const result = await (process.argv[2] === 'summary' ? summarizeWorkspaceImpact(input) : explainWorkspaceImpact(input)); " +
          "console.log(JSON.stringify(result)); } catch (e) { console.error(e.message); process.exitCode = 1; }",
        resolveDir: process.cwd(),
      },
      bundle: true, packages: "external", platform: "node", format: "esm", alias: { "@": resolve("src") }, outfile: script,
    });
    await write(input, JSON.stringify(request));
    const run = async (mode: string) => (await exec(process.execPath, [script, mode, input])).stdout;
    const summary = WorkspaceImpactSummarySchema.parse(JSON.parse(await run("summary")));
    const same = WorkspaceImpactSummarySchema.parse(JSON.parse(await run("summary")));
    expect(same.analysisId).toBe(summary.analysisId);
    const requestDetail = detail(summary);
    await write(input, JSON.stringify(requestDetail));
    const result = WorkspaceImpactDetailSchema.parse(JSON.parse(await run("detail")));
    expect(result.analysisId).toBe(summary.analysisId);
    expect(result.evidence.length).toBeGreaterThan(0);
    await write(join(api.path, "raw.ts"), Buffer.from([0x81]));
    await expect(run("detail")).rejects.toThrow("Workspace impact evidence changed");
  });

  it("records declared diff provenance and ignores payload in expansion", async () => {
    const { api, request } = await fixture();
    const diff = [
      "diff --git a/space name.go b/space name.go", "new file mode 100644", "--- /dev/null", "+++ b/space name.go\t",
      "@@ -0,0 +1 @@",
      "+sensitive fixture text",
    ].join("\r\n") + "\r\n";
    const summary = await summarizeWorkspaceImpact({ ...request, input: { kind: "diff", base: "HEAD", source: "external", diff } });
    expect(summary.input).toMatchObject({ kind: "diff", base: api.head, source: "external", diffHash: expect.any(String) });
    expect(summary.items.some(({ target }) => target.path === "space name.go")).toBe(true);
    const expanded = await explainWorkspaceImpact(detail(summary));
    expect(JSON.stringify([summary, expanded])).not.toContain("sensitive fixture text");
  });

  it("keeps a nested WikiTarget and its exact commit locations inside the registered subtree", async () => {
    const monorepo = await checkout("mono", 1, { "packages/front/source.test.ts": "export const answer = 1;\n", "other.ts": "export const sibling = 1;\n" });
    const child = join(monorepo.path, "packages", "front");
    const wiki = join(child, WIKI_DIR);
    await write(wikiPolicyPath(wiki), JSON.stringify({ project: { id: projectId(2) } }));
    const isolated = await checkout("isolated", 3, { "package.json": '{"name":"isolated"}' });
    await addProject({ path: child });
    const workspace = await createWorkspace({ name: "Subtree", members: [child, isolated.path], location: join(root, "workspace") });
    await write(join(child, "source.test.ts"), "export const answer = 2;\n");
    await write(join(monorepo.path, "other.ts"), "export const sibling = 2;\n");
    await git(monorepo.path, "add", "-A");
    await git(monorepo.path, "commit", "-m", "Both projects changed");
    const head = await git(monorepo.path, "rev-parse", "HEAD");
    const summary = WorkspaceImpactSummarySchema.parse(await summarizeWorkspaceImpact({
      version: 1, workspaceId: workspace.id, member: projectId(2), input: { kind: "commits", base: monorepo.head, head },
    }));
    expect(summary.items.map(({ target }) => target.path)).toEqual(["source.test.ts"]);
    expect(summary.items[0].suggestedTests).toEqual(expect.arrayContaining([
      expect.objectContaining({ basis: "base", commit: monorepo.head, path: "source.test.ts" }),
      expect.objectContaining({ basis: "head", commit: head, path: "source.test.ts" }),
    ]));
  });

  it("uses installed Git and ignores ambient overrides that point outside the selected checkout", async () => {
    const { api, web, request } = await fixture();
    await write(join(api.path, process.platform === "win32" ? "git.exe" : "git"), "This is a repository file.\n");
    vi.stubEnv("GIT_DIR", join(web.path, ".git"));
    vi.stubEnv("GIT_WORK_TREE", web.path);
    const summary = await summarizeWorkspaceImpact({ ...request, input: { kind: "commits", base: "HEAD", head: "HEAD" } });
    expect(summary.input).toEqual({ kind: "commits", base: api.head, head: api.head });
    expect(summary.items).toEqual([]);
  });
});

describe("Workspace impact diff parser", () => {
  it.each([
    "diff --git a/../outside b/../outside\nold mode 100644\nnew mode 100755\n",
    "diff --git a/f b/f\n--- a/f\n+++ b/f\n@@ -1,2 +1,2 @@\n-one\n+two\n",
    'diff --git "a/\\056\\056/outside" "b/\\056\\056/outside"\nold mode 100644\nnew mode 100755\n',
    "diff --git a/f b/f\nrename from f\nrename to ../other\n",
    "diff --git a/f b/f\n--- a/f\n+++ b/f\n@@ -1 +1 @@\n-one\n+two\n+extra\n",
  ])("rejects malformed or unsafe patches (%#)", (diff) => {
    expect(() => parseImpactDiff(diff)).toThrow("well-formed Git unified diff");
  });
});
