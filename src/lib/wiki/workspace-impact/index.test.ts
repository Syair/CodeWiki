import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rename, rm, stat, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import { build } from "esbuild";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { contentHash } from "@/lib/code/hash";
import * as gitPort from "@/lib/git";
import { addProject } from "@/lib/projects/registry";
import { readCheckoutToken } from "@/lib/wiki/workspace/checkout-token";
import * as workspaceLocation from "@/lib/projects/workspace-location";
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
import { ImpactGit } from "./git";
import {
  explainWorkspaceImpact, expandWorkspaceImpact, hintWorkspaceImpact, summarizeWorkspaceImpact,
  WorkspaceImpactDetailSchema, WorkspaceImpactSummarySchema,
  workspaceImpactMemberId, type WorkspaceImpactRequest, type WorkspaceImpactSummary,
} from "./index";

const exec = promisify(execFile);
const { definitionPath, readDefinition } = workspaceLocation;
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

// Every test that calls checkout() creates Git repositories and runs an analysis over them (COD-324).
const GIT_FIXTURE_TIMEOUT = 15_000;

async function checkout(name: string, serial: number, files: Record<string, string>, features: Feature[] | null = [], register = true) {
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
  if (register) await addProject({ path });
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

it("replaces absolute and file-URL registry display names with opaque member ids", { timeout: GIT_FIXTURE_TIMEOUT }, async () => {
  const { request, api, web, third } = await fixture(true);
  await addProject({ path: api.path, name: api.path });
  await addProject({ path: web.path, name: ' "file:///C:/Users/fixture/private-checkout" ' });
  const summary = await summarizeWorkspaceImpact(request);
  for (const project of [api, web]) {
    const member = summary.members.find(({ projectId }) => projectId === project.projectId);
    expect(member).toBeDefined();
    expect(member?.name).toBe(member?.id);
  }
  expect(summary.members.find(({ projectId }) => projectId === third?.projectId)?.name).toBe("isolated");
});

describe("Workspace impact operation", { timeout: GIT_FIXTURE_TIMEOUT }, () => {
  // Builds three Git checkouts and analyzes package, HTTP, and cycle evidence across them.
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
  }, 20_000);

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
    const hint = await hintWorkspaceImpact({ ...request, mode: "hint", budget: { maxResponseBytes: 8192 } });
    const consumer = hint.candidates.filter(c => c.featureId === clientFeature.featureId);
    expect(consumer).toHaveLength(1);
    expect(consumer[0].via.map(i => hint.reasons[i])).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "connection", review: "approved", effect: "review-only", freshness: "stale" }),
      expect.objectContaining({ kind: "hand-over", review: "unverified", effect: "review-only", strength: "user-transition" }),
    ]));
    const selected = await expandWorkspaceImpact({
      version: 1, mode: "expand", workspaceId: request.workspaceId, context: hint.context, ids: [consumer[0].id],
      maxResponseBytes: 8192,
    });
    expect(selected.items[0].paths!.length + selected.omitted.paths).toBe(consumer[0].paths);
    expect(JSON.stringify([hint, selected])).not.toContain("private note");
    expect(await readFile(workspaceMap)).toEqual(before);
  }, 30_000);

  // Creates real Git histories and checks a rename and deletion from a detached checkout.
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
  }, 20_000);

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

  it("gives a caller that asks no checkout tokens the V1 response, and one that asks the tokens of the directories it pinned (COD-309 review)", async () => {
    const { request, api } = await fixture();
    // The member shape published before checkout tokens existed, as strict as it was.
    const v1Member = z.strictObject({
      id: z.string(), projectId: z.string().nullable(), name: z.string(),
      checkout: z.enum(["resolved", "unavailable", "ambiguous"]),
      revision: z.strictObject({
        commit: z.string().nullable(), dirty: z.boolean().nullable(),
        dirtyStatusHash: z.string().nullable(), scannedContentHash: z.string().nullable(),
      }),
      mapRevision: z.string().nullable(),
    });
    const plain = WorkspaceImpactSummarySchema.parse(await summarizeWorkspaceImpact(request));
    expect(z.array(v1Member).safeParse(plain.members).success).toBe(true);
    expect(JSON.stringify(plain)).not.toContain("checkoutToken");

    const asked = WorkspaceImpactSummarySchema.parse(await summarizeWorkspaceImpact({ ...request, include: ["checkoutTokens"] }));
    const tokenA = await readCheckoutToken(api.projectId, { cwd: api.path, wikiDir: api.wiki });
    expect(asked.members.find(({ projectId }) => projectId === api.projectId)!.checkoutToken).toBe(tokenA);
    // The token is no part of the analysis: the same id, context and items either way.
    expect(asked.analysisId).toBe(plain.analysisId);
    expect(asked.items.map(({ id }) => id)).toEqual(plain.items.map(({ id }) => id));
    // An unknown include is refused by the request schema.
    await expect(summarizeWorkspaceImpact({ ...request, include: ["paths"] })).rejects.toThrow();

    // Wiki A is replaced by a copy, B, before the next analysis runs: that analysis names B, never A.
    await rename(api.wiki, join(root, "wiki-a"));
    await mkdir(api.wiki);
    for (const name of [wikiPolicyPath(""), featureMapPath("")]) {
      await writeFile(join(api.wiki, name), await readFile(join(root, "wiki-a", name)));
    }
    const after = WorkspaceImpactSummarySchema.parse(await summarizeWorkspaceImpact({ ...request, include: ["checkoutTokens"] }));
    const tokenB = await readCheckoutToken(api.projectId, { cwd: api.path, wikiDir: api.wiki });
    expect(tokenB).not.toBe(tokenA);
    expect(after.members.find(({ projectId }) => projectId === api.projectId)!.checkoutToken).toBe(tokenB);
  });

  it("still expands a context its summary issued without checkout tokens, and one issued with them (COD-309 review)", async () => {
    const { request } = await fixture();
    for (const include of [undefined, ["checkoutTokens"] as const]) {
      const summary = WorkspaceImpactSummarySchema.parse(
        await summarizeWorkspaceImpact(include ? { ...request, include: [...include] } : request),
      );
      const expanded = WorkspaceImpactDetailSchema.parse(await explainWorkspaceImpact(detail(summary)));
      expect(expanded.analysisId).toBe(summary.analysisId);
      expect(expanded.evidence.length).toBeGreaterThan(0);
    }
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

  // Bundles the analysis and starts four Node processes against real Git checkouts.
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
  }, 20_000);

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


describe("PR 209 review regressions", { timeout: GIT_FIXTURE_TIMEOUT }, () => {
  it("refuses a junction retargeted to an NTFS checkout whose path folds to the registered key", async ({ skip }) => {
    if (process.platform !== "win32") return skip("Requires Windows path folding and NTFS junctions.");
    const first = await checkout("ClientK", 1, { "src/shared.ts": "export const value = 1;\n" }, [], false);
    const secondPath = join(root, "Client\u212A");
    if (await realpath(secondPath).catch(() => null)) return skip("This volume aliases ASCII K and Kelvin sign K.");
    const second = await checkout("Client\u212A", 2, { "src/shared.ts": "export const value = 2;\n" }, [], false);
    const [left, right] = await Promise.all([stat(first.path, { bigint: true }), stat(second.path, { bigint: true })]);
    if (left.ino === right.ino && left.dev === right.dev) return skip("This volume reports one physical directory for both names.");
    expect(first.identity).toBe(second.identity);
    const alias = join(root, "registered-link");
    await symlink(first.path, alias, "junction");
    await addProject({ path: alias });
    const workspace = await createWorkspace({ name: "Pinned", members: [alias], location: join(root, "saved") });
    const request = {
      version: 1, workspaceId: workspace.id, member: wsId(workspace, first),
      input: { kind: "seeds", seeds: [{ kind: "file", path: "src/shared.ts" }] },
    };
    expect((await summarizeWorkspaceImpact(request)).members[0].revision.commit).toBe(first.head);
    await unlink(alias);
    await symlink(second.path, alias, "junction");
    const reported = await summarizeWorkspaceImpact(request);
    expect(reported.members[0]).toMatchObject({
      checkout: "unavailable", projectId: null, revision: { commit: null, scannedContentHash: null },
    });
    expect(reported.coverage).toContainEqual(expect.objectContaining({ code: "member-source-missing-or-moved" }));
    expect(reported.items.flatMap(({ suggestedReads }) => suggestedReads)).toEqual([]);
  });

  it("keeps the dirty consumer's shared relative symbol out of the provider's parse cache", async () => {
    const path = "src/shared.ts";
    const cleanBody = "export function link() { return 1; }";
    const dirtyBody = "export function link() { return 2; }";
    const reference = { kind: "symbol", path, symbol: "link" } as const;
    const provider = testFeature("Provider");
    provider.evidence[0].reference = reference;
    const consumer = testFeature("Consumer");
    consumer.evidence[0].reference = reference;
    const api = await checkout("api", 1, { [path]: cleanBody + "\n" }, [provider]);
    const web = await checkout("web", 2, { [path]: cleanBody + "\n" }, [consumer]);
    await write(join(web.path, path), dirtyBody + "\n");
    const workspace = await createWorkspace({ name: "Independent symbols", members: [api.path, web.path], location: join(root, "saved") });
    await write(workspaceMapPath(workspace.location!), serializeWorkspaceMap({
      schemaVersion: 4, externals: [], handOvers: [],
      connections: [{
        connectionId: ConnectionIdSchema.parse(projectId(22)), verb: "triggers", note: "",
        from: { kind: "feature", projectId: api.projectId, featureId: provider.featureId },
        to: { kind: "feature", projectId: web.projectId, featureId: consumer.featureId },
        evidence: [api, web].map(({ projectId, head }) => ({
          projectId, reference, capture: { state: "captured", snapshot: { commit: head, clean: true },
            contentHash: contentHash(cleanBody), capturedAt: "2026-12-01T00:00:00.000Z" },
        })),
      }],
    }));
    const summary = await summarizeWorkspaceImpact({
      version: 1, workspaceId: workspace.id, member: api.projectId, input: { kind: "seeds", seeds: [{ kind: "file", path }] },
    });
    const connection = summary.evidence.find(({ kind }) => kind === "connection");
    expect(connection).toMatchObject({ freshness: "stale", effect: "review-only" });
    expect((await explainWorkspaceImpact(detail(summary, [connection!.id]))).evidence[0]).toMatchObject({
      freshness: "stale", effect: "review-only",
    });
  });

  it("refuses a 24 MiB Workspace definition even when source scanning is disabled", async () => {
    const { workspace, request } = await fixture();
    const definition = definitionPath(workspace.location!);
    const text = await readFile(definition, "utf8");
    await writeFile(definition, text + " ".repeat(24 * 1024 * 1024));
    await expect(summarizeWorkspaceImpact({
      ...request, limits: { scanFiles: 0, scanBytes: 0, scanEntries: 0 },
    })).rejects.toMatchObject({ outcome: "conflict", message: expect.stringMatching(/(limit|too large)/i) });
  });

  it("refuses a Workspace definition linked outside its save directory", async ({ skip }) => {
    const { workspace, request } = await fixture();
    const definition = definitionPath(workspace.location!);
    const outside = join(root, "outside.json");
    await rename(definition, outside);
    try {
      await symlink(outside, definition, "file");
    } catch (error) {
      if (["EPERM", "EACCES", "ENOSYS"].includes((error as NodeJS.ErrnoException).code ?? "")) {
        return skip("The environment cannot create file symlinks.");
      }
      throw error;
    }
    await expect(summarizeWorkspaceImpact(request)).rejects.toMatchObject({
      outcome: "conflict", message: expect.stringMatching(/(unsafe|link)/i),
    });
  });

  it("rejects a replaced save directory between the definition and the map reads", async () => {
    const { workspace, request } = await fixture();
    const directory = workspace.location!;
    const definition = await readFile(definitionPath(directory));
    const reader = vi.spyOn(workspaceLocation, "readDefinition").mockImplementationOnce(async (...args) => {
      const parsed = await readDefinition(...args);
      await rename(directory, join(root, "original-save"));
      await write(definitionPath(directory), definition);
      return parsed;
    });
    try {
      await expect(summarizeWorkspaceImpact(request)).rejects.toMatchObject({
        outcome: "conflict", message: expect.stringContaining("pinned Workspace directory changed"),
      });
    } finally {
      reader.mockRestore();
    }
  });

  it.each(["workspaces.json", "config.json"])("bounds %s before parsing registry metadata", async (name) => {
    const { request } = await fixture();
    const file = join(root, "home", ".codewiki", name);
    await writeFile(file, (await readFile(file, "utf8")) + " ".repeat(2 * 1024 * 1024));
    await expect(summarizeWorkspaceImpact(request)).rejects.toMatchObject({
      outcome: "conflict", message: expect.stringMatching(/(limit|too large)/i),
    });
  });

  it("preflights four oversized historical blobs and still reads a later affordable change", async () => {
    const large = (n: number) => "export const x = " + n + ";\n//" + "a".repeat(8192) + "\n";
    const api = await checkout("api", 1, { "a.ts": large(1), "b.ts": large(1), "c.ts": "export const z = 1;\n" });
    await write(join(api.path, "a.ts"), large(2));
    await write(join(api.path, "b.ts"), large(2));
    await write(join(api.path, "c.ts"), "export const z = 2;\n");
    await git(api.path, "add", "-A");
    await git(api.path, "commit", "-m", "Three modifications");
    const head = await git(api.path, "rev-parse", "HEAD");
    const probe = new ImpactGit(api.path, new AbortController().signal);
    expect(await probe.checkout()).toBe(head);
    const process = vi.spyOn(gitPort, "runGit");
    try {
      const budget = { files: 6, bytes: 1024, entries: 0 };
      for (const path of ["a.ts", "b.ts"]) {
        expect(await probe.symbols({ path, status: "modified" }, api.head, head, budget)).toMatchObject({ status: "limit" });
      }
      expect(process.mock.calls.filter(([, args]) => args.includes("cat-file") && args.includes("blob"))).toHaveLength(0);
      expect(budget.bytes).toBe(1024);
      expect(await probe.symbols({ path: "c.ts", status: "modified" }, api.head, head, budget)).toMatchObject({
        status: "ok", symbols: { changed: ["z"] },
      });
      expect(budget.bytes).toBe(1024 - 2 * Buffer.byteLength("export const z = 1;\n"));
    } finally {
      process.mockRestore();
    }
  });

  it("attributes a changed declaration without promoting an unchanged named sibling", async () => {
    const path = "src/actions.ts";
    const updated = testFeature("Update");
    updated.evidence[0].reference = { kind: "symbol", path, symbol: "update" };
    const unchanged = testFeature("Unchanged");
    unchanged.evidence[0].reference = { kind: "symbol", path, symbol: "unchanged" };
    const fileOnly = testFeature("File", { files: [path] });
    const initial = "export function update() { return 1; }\nexport function unchanged() { return true; }\n";
    const api = await checkout("api", 1, { [path]: initial }, [updated, unchanged, fileOnly]);
    const workspace = await createWorkspace({ name: "Precision", members: [api.path], location: join(root, "saved") });
    await write(join(api.path, path), initial.replace("return 1", "return 2"));
    await git(api.path, "add", "-A");
    await git(api.path, "commit", "-m", "Change update only");
    const reported = WorkspaceImpactSummarySchema.parse(await summarizeWorkspaceImpact({
      version: 1, workspaceId: workspace.id, member: api.projectId,
      input: { kind: "commits", base: api.head, head: "HEAD" },
    }));
    expect(reported.items.some(({ target }) => target.featureId === unchanged.featureId)).toBe(false);
    expect(reported.evidence).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "feature-reference", to: expect.objectContaining({ featureId: updated.featureId }), referenceMatch: "symbol" }),
      expect.objectContaining({ kind: "feature-reference", to: expect.objectContaining({ featureId: fileOnly.featureId }), referenceMatch: "file" }),
    ]));
  });

  it("reads the same stored relationship through a Windows 8.3 Workspace save path", async ({ skip }) => {
    if (process.platform !== "win32") return skip("Requires Windows 8.3 aliases.");
    const rawTemp = tmpdir();
    const physicalTemp = await realpath(rawTemp);
    if (!/~\d/i.test(rawTemp) || pathIdentity(rawTemp) === pathIdentity(physicalTemp)) {
      return skip("The Windows temp directory does not expose an 8.3 alias.");
    }
    const { workspace, workspaceMap, request, api, web, providerFeature, clientFeature } = await fixture();
    const alias = join(rawTemp, relative(physicalTemp, workspace.location!));
    expect(await realpath(alias)).toBe(await realpath(workspace.location!));
    expect((await readDefinition(alias, workspace.id)).ok).toBe(true);
    const index = join(root, "home", ".codewiki", "workspaces.json");
    await write(index, JSON.stringify({ version: 2, workspaces: [{ id: workspace.id, location: alias }] }));
    await write(workspaceMap, serializeWorkspaceMap({
      schemaVersion: 4, externals: [], connections: [],
      handOvers: [{
        from: { projectId: api.projectId, featureId: providerFeature.featureId },
        to: { projectId: web.projectId, featureId: clientFeature.featureId },
      }],
    }));
    const summary = await summarizeWorkspaceImpact({ ...request, input: {
      kind: "seeds", seeds: [{ kind: "feature", featureId: providerFeature.featureId }],
    } });
    expect(summary.evidence).toContainEqual(expect.objectContaining({ kind: "hand-over" }));
    expect(summary.coverage.some(({ code }) => code === "workspace-map-location-unavailable")).toBe(false);
  });

  it("fits the fixed summary envelope with twelve JSON-escaped registered labels and zero candidates", async () => {
    const members: string[] = [];
    for (let i = 1; i <= 12; i++) {
      const path = join(root, "project-" + i);
      await write(wikiPolicyPath(join(path, WIKI_DIR)), JSON.stringify({ project: { id: projectId(i) } }));
      await write(join(path, "tracked.ts"), "export const fixture = true;\n");
      await git(path, "init", "-b", "main");
      await git(path, "add", "-A");
      await git(path, "commit", "-m", "Initial");
      await addProject({ path, name: "\u0001".repeat(120) });
      members.push(path);
    }
    const workspace = await createWorkspace({ name: "Large labels", members, location: join(root, "saved") });
    const limit = 12288;
    const summary = WorkspaceImpactSummarySchema.parse(await summarizeWorkspaceImpact({
      version: 1, workspaceId: workspace.id, member: projectId(1),
      input: { kind: "seeds", seeds: [{ kind: "file", path: "tracked.ts" }] },
      limits: { items: 0, summaryBytes: limit, timeMs: 25000 },
    }));
    expect(summary.context).not.toBeNull();
    expect(summary.members).toHaveLength(12);
    expect(summary.items).toEqual([]);
    expect(Buffer.byteLength(JSON.stringify(summary))).toBeLessThanOrEqual(limit);
    expect(summary.coverage).toContainEqual(expect.objectContaining({ code: "member-label-output-limit" }));
  }, 30000);
});


describe("PR 209 verification regressions", { timeout: GIT_FIXTURE_TIMEOUT }, () => {
  const registryPath = () => join(root, "home", ".codewiki", "config.json");

  async function useLegacyPath(original: string, spelling: string): Promise<Buffer> {
    const path = registryPath();
    const registry = JSON.parse(await readFile(path, "utf8"));
    const project = registry.projects.find((item: { path: string }) => item.path === original);
    delete project.registeredRoot;
    project.path = spelling;
    const bytes = Buffer.from(JSON.stringify(registry));
    await writeFile(path, bytes);
    return bytes;
  }

  for (const kind of ["lowercase", "8.3"]) it(`accepts a ${kind} legacy Windows checkout spelling without rewriting the registry`, async ({ skip }) => {
    if (process.platform !== "win32") return skip("Requires Windows case or 8.3 path aliases.");
    const api = await checkout("ClientK", 1, { "client.ts": "export const fixture = true;\n" });
    const workspace = await createWorkspace({ name: "Legacy", members: [api.path], location: join(root, "saved") });
    const rawTemp = tmpdir();
    const physicalTemp = await realpath(rawTemp);
    if (kind === "8.3" && (!/~\d/i.test(rawTemp) || pathIdentity(rawTemp) === pathIdentity(physicalTemp))) {
      return skip("The Windows temp directory does not expose an 8.3 alias.");
    }
    const spelling = kind === "lowercase" ? join(root, "clientk") : join(rawTemp, relative(physicalTemp, api.path));
    if (await realpath(spelling).catch(() => null) !== await realpath(api.path)) {
      return skip("The fixture directory does not resolve through this Windows alias.");
    }
    expect(spelling).not.toBe(api.path);
    const bytes = await useLegacyPath(api.path, spelling);
    const summary = await summarizeWorkspaceImpact({
      version: 1, workspaceId: workspace.id, member: api.projectId,
      input: { kind: "seeds", seeds: [{ kind: "file", path: "client.ts" }] },
    });
    expect(summary.members[0]).toMatchObject({ checkout: "resolved", revision: { commit: api.head } });
    expect(summary.items[0].suggestedReads).toContainEqual(expect.objectContaining({ path: "client.ts" }));
    expect(await readFile(registryPath())).toEqual(bytes);
  });


  for (const nested of [false, true]) {
    const placement = nested ? "ancestor junction" : "checkout junction";
    it("refuses an unpinned legacy junction retargeted before analysis via the " + placement, async ({ skip }) => {
      if (process.platform !== "win32") return skip("Requires Windows path folding and NTFS junctions.");
      const checkoutName = (name: string) => nested ? join(name, "package") : name;
      const file = "client.ts";
      const first = await checkout(checkoutName("ClientK"), 1, { [file]: "export const fixture = 1;\n" }, [], false);
      if (await realpath(join(root, "Client\u212A")).catch(() => null)) {
        return skip("This volume aliases ASCII K and Kelvin sign K.");
      }
      const second = await checkout(checkoutName("Client\u212A"), 2, { [file]: "export const fixture = 2;\n" }, [], false);
      const [left, right] = await Promise.all([stat(first.path, { bigint: true }), stat(second.path, { bigint: true })]);
      if (left.ino === right.ino && left.dev === right.dev) {
        return skip("This volume reports one physical directory for both names.");
      }
      expect(first.identity).toBe(second.identity);

      const alias = join(root, "legacy-client");
      const registered = nested ? join(alias, "package") : alias;
      const target = (path: string) => nested ? dirname(path) : path;
      await symlink(target(first.path), alias, "junction");
      await addProject({ path: registered });
      const workspace = await createWorkspace({ name: "Unpinned", members: [registered], location: join(root, "saved") });
      const bytes = await useLegacyPath(registered, registered);
      await unlink(alias);
      await symlink(target(second.path), alias, "junction");
      expect(await realpath(registered)).toBe(second.path);

      const run = vi.spyOn(gitPort, "runGit");
      try {
        const summary = WorkspaceImpactSummarySchema.parse(await summarizeWorkspaceImpact({
          version: 1, workspaceId: workspace.id, member: wsId(workspace, first),
          input: { kind: "seeds", seeds: [{ kind: "file", path: file }] },
        }));
        expect(summary.members[0]).toMatchObject({
          checkout: "unavailable", projectId: null, revision: { commit: null, scannedContentHash: null },
        });
        expect(summary.coverage).toContainEqual(expect.objectContaining({ code: "member-registration-link-without-pin-reregister" }));
        expect(summary.items.flatMap(({ suggestedReads }) => suggestedReads)).toEqual([]);
        expect(run).not.toHaveBeenCalled();
        expect(await readFile(registryPath())).toEqual(bytes);
      } finally {
        run.mockRestore();
      }
    });
  }

  it("rejects a pinned checkout alias retargeted during analysis even while its original directory exists", async ({ skip }) => {
    const first = await checkout("original", 1, { "client.ts": "export const fixture = 1;\n" }, [], false);
    const second = await checkout("replacement", 2, { "client.ts": "export const fixture = 2;\n" }, [], false);
    const alias = join(root, "legacy-link");
    const linkType = process.platform === "win32" ? "junction" : "dir";
    try {
      await symlink(first.path, alias, linkType);
    } catch (error) {
      if (["EPERM", "EACCES", "ENOSYS"].includes((error as NodeJS.ErrnoException).code ?? "")) {
        return skip("The environment cannot create directory links.");
      }
      throw error;
    }
    await addProject({ path: alias });
    const workspace = await createWorkspace({ name: "Legacy alias", members: [alias], location: join(root, "saved") });
    const bytes = await readFile(registryPath());
    const request = {
      version: 1, workspaceId: workspace.id, member: wsId(workspace, first),
      input: { kind: "seeds", seeds: [{ kind: "file", path: "client.ts" }] },
    };
    expect((await summarizeWorkspaceImpact(request)).members[0]).toMatchObject({
      checkout: "resolved", revision: { commit: first.head },
    });
    const originalRun = gitPort.runGit;
    const probe = vi.spyOn(gitPort, "runGit").mockImplementationOnce(async (...args) => {
      const result = await originalRun(...args);
      await unlink(alias);
      await symlink(second.path, alias, linkType);
      return result;
    });
    try {
      await expect(summarizeWorkspaceImpact(request)).rejects.toMatchObject({
        outcome: "conflict", message: expect.stringContaining("pinned Workspace directory changed"),
      });
      expect(await realpath(first.path)).toBe(first.path);
      expect(await readFile(registryPath())).toEqual(bytes);
    } finally {
      probe.mockRestore();
    }
  });

  it("finds a touched method and its enclosing class while excluding unchanged qualified siblings", async () => {
    const path = "src/orders.ts";
    const symbols = ["OrderService", "OrderService.fetchOrder", "OrderService.cancelOrder", "OtherService.fetchOrder"];
    const features = symbols.map((symbol) => {
      const feature = testFeature(symbol);
      feature.evidence[0].reference = { kind: "symbol", path, symbol };
      return feature;
    });
    const initial = [
      "export class OrderService {",
      "  fetchOrder() { return 1; }",
      "  cancelOrder() { return false; }",
      "}",
      "export class OtherService {",
      "  fetchOrder() { return 100; }",
      "}",
      "",
    ].join("\n");
    const api = await checkout("api", 1, { [path]: initial }, features);
    const workspace = await createWorkspace({ name: "Order declarations", members: [api.path], location: join(root, "saved") });
    await write(join(api.path, path), initial.replace("return 1;", "return 2;"));
    await git(api.path, "add", "-A");
    await git(api.path, "commit", "-m", "Change fetchOrder");
    const reported = WorkspaceImpactSummarySchema.parse(await summarizeWorkspaceImpact({
      version: 1, workspaceId: workspace.id, member: api.projectId,
      input: { kind: "commits", base: api.head, head: "HEAD" },
    }));
    expect(reported.items.filter(({ reach, target }) => reach === "direct" && target.kind === "feature")
      .map(({ target }) => target.featureId).sort()).toEqual(features.slice(0, 2).map(({ featureId }) => featureId).sort());
    for (const feature of features.slice(0, 2)) {
      expect(reported.evidence).toContainEqual(expect.objectContaining({
        kind: "feature-reference", to: expect.objectContaining({ featureId: feature.featureId }), referenceMatch: "symbol",
      }));
    }
    const expanded = await explainWorkspaceImpact(detail(reported, reported.evidence
      .filter(({ kind }) => kind === "file-change").map(({ id }) => id)));
    expect(expanded.evidence[0].symbols).toEqual({ changed: ["fetchOrder"], added: [], removed: [] });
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
