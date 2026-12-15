/**
 * Smoke test for the headless CLI as users run it: `bin/codewiki.mjs
 * <command>` loading the esbuild bundle at dist/cli/cli.mjs (P6).
 *
 * src/cli/main.test.ts drives the commands from source. That proves nothing
 * about the artifact, which is where the MCP bundle's packaging regressions
 * lived (scripts/mcp-bundle.test.ts): a bundle never emitted, a tree-sitter
 * runtime the probe could not find, a zod schema esbuild tree-shook away.
 * `status --json` exercises all three, since it validates its output against
 * a zod schema here and sweeps a real Page through the grammar probe.
 */

import { execFileSync, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { appendFile, copyFile, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { POST as impactSummary } from "@/app/api/workspaces/impact/route";
import { POST as impactDetail } from "@/app/api/workspaces/impact/detail/route";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerWorkspaceImpactTools } from "@/lib/mcp/tools/workspace-impact-tools";
import { ImpactExpansionSchema, ImpactHintSchema } from "@/lib/wiki/workspace-impact/hint-schema";
import { StatusReportSchema } from "@/cli/status-schema";
import { SweepReportSchema } from "@/cli/sweep-schema";
import { WorkspaceImpactDetailSchema, WorkspaceImpactSummarySchema, type ImpactInput } from "@/lib/wiki/workspace-impact/schema";
import { createImpactTransportFixture, transportRoute, transportSecret } from "@/test/workspace-impact-transport";
import { revalidateBundledPage } from "@/test/bundled-cli";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const BUILD_TIMEOUT_MS = 180_000;

let dir: string;
/**
 * A package root of its own: the shipped bin files and a dist/ holding only
 * the CLI bundle and its vendored runtime. The repository's dist/ is never
 * touched, because scripts/mcp-bundle.test.ts rebuilds and serves from it in
 * a parallel worker.
 */
let pkg: string;
const bin = () => join(pkg, "bin", "codewiki.mjs");

/** Git with no user or system config, so a contributor's settings cannot reach the fixture. */
function git(cwd: string, ...args: string[]) {
  execFileSync("git", args, {
    cwd,
    stdio: "pipe",
    env: {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: join(dir, "empty.gitconfig"),
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@t",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@t",
    },
  });
}

function codewiki(args: string[], cwd: string, env: Record<string, string> = {}, input?: string) {
  const result = spawnSync(process.execPath, [bin(), ...args], {
    cwd,
    encoding: "utf8",
    input,
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(dir, "empty.gitconfig"), ...env },
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

describe("the packaged codewiki CLI", () => {
  beforeAll(async () => {
    dir = await realpath(await mkdtemp(join(tmpdir(), "codewiki-cli-bundle-")));
    pkg = join(dir, "pkg");
    await mkdir(join(pkg, "bin"), { recursive: true });
    for (const name of await readdir(join(root, "bin"))) {
      if (name.endsWith(".mjs")) await copyFile(join(root, "bin", name), join(pkg, "bin", name));
    }
    // The bins read the Node floor from the manifest npm ships beside them.
    await copyFile(join(root, "package.json"), join(pkg, "package.json"));
    // Model npm's installed dependencies here. The tarball smoke test checks
    // real npm resolution without access to the development dependencies.
    await symlink(join(root, "node_modules"), join(pkg, "node_modules"), "junction");
    execFileSync(
      process.execPath,
      [join(root, "scripts", "build-cli.mjs"), "--dist", join(pkg, "dist")],
      { cwd: root, stdio: "pipe" },
    );
  }, BUILD_TIMEOUT_MS);

  beforeAll(async () => {
    await writeFile(join(dir, "empty.gitconfig"), "", "utf8");
    const repo = join(dir, "repo");
    await mkdir(join(repo, "src"), { recursive: true });
    await mkdir(join(repo, ".codewiki"), { recursive: true });
    git(dir, "init", "--quiet", "--initial-branch=main", repo);
    await writeFile(join(repo, "src", "alpha.ts"), "export function alpha() {\n  return 1;\n}\n", "utf8");
    git(repo, "add", "-A");
    git(repo, "commit", "--quiet", "--no-verify", "-m", "code");
    await writeFile(
      join(repo, ".codewiki", "alpha.mdx"),
      [
        "---",
        "id: ALPHA",
        "title: Alpha",
        "type: module",
        "generated_at_sha: HEAD_SHA",
        "references:",
        "  - kind: symbol",
        "    path: src/alpha.ts",
        "    symbol: alpha",
        "---",
        "",
        "# Alpha",
        "",
      ].join("\n"),
      "utf8",
    );
    const head = execFileSync("git", ["rev-parse", "--short=12", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();
    const pagePath = join(repo, ".codewiki", "alpha.mdx");
    await writeFile(pagePath, (await readFile(pagePath, "utf8")).replace("HEAD_SHA", head), "utf8");
    git(repo, "add", "-A");
    git(repo, "commit", "--quiet", "--no-verify", "-m", "wiki");
    // The cited symbol goes away. Only the parser can say so: git sees a
    // changed file, and Broken needs the grammar to find no `alpha` in it.
    await writeFile(join(repo, "src", "alpha.ts"), "export function beta() {\n  return 2;\n}\n", "utf8");
    git(repo, "add", "-A");
    git(repo, "commit", "--quiet", "--no-verify", "-m", "rename");
    // A directory named like a reserved command, for the collision cases.
    await mkdir(join(dir, "status"));
  });

  afterAll(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it("emits the bundle with the tree-sitter runtime beside it", () => {
    expect(existsSync(join(pkg, "dist", "cli", "cli.mjs"))).toBe(true);
    expect(existsSync(join(pkg, "dist", "node_modules", "web-tree-sitter"))).toBe(true);
  });

  it("compiles the e2e profile's model endpoint away, though it bundles Agent resolution (COD-312)", async () => {
    const bundle = await readFile(join(pkg, "dist", "cli", "cli.mjs"), "utf8");
    expect(bundle).toContain("async function testModelEndpoint(");
    expect(bundle).not.toContain("test-model-endpoints.json");
  });

  it("runs status --json through the bundle, resolving a symbol with the vendored grammar", () => {
    const { status, stdout, stderr } = codewiki(["status", "--json", "--source", "repo"], dir);
    expect(stderr).toBe("");
    expect(status).toBe(0);
    const report = StatusReportSchema.parse(JSON.parse(stdout));
    expect(report.pages).toEqual([expect.objectContaining({ slug: "alpha", drift: "broken" })]);
    expect(report.basis.shape).toBe("in-repo");
  });

  it("revalidates a Page with a Mermaid chart through the bundled CLI", async () => {
    const repo = join(dir, "mermaid-repo");
    const wiki = join(repo, ".codewiki");
    git(dir, "init", "--quiet", "--initial-branch=main", repo);
    git(repo, "commit", "--quiet", "--allow-empty", "--no-verify", "-m", "init");
    const head = execFileSync("git", ["rev-parse", "--short=12", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();
    const chart = '<Mermaid title="Request path" chart={`flowchart LR\n  A --> B`} />';
    await mkdir(wiki);
    await writeFile(join(wiki, "routing.mdx"), [
      "---", "id: ROUTING", "title: Request routing", "type: flow", `generated_at_sha: ${head}`, "---",
      "", "# Request routing", "", "Requests move from A to B.", "", chart, "",
    ].join("\n"));

    const output = revalidateBundledPage(join(pkg, "dist", "cli", "cli.mjs"), repo, "routing");
    expect(output).toContain("Revalidated routing at");
    expect(await readFile(join(wiki, "routing.mdx"), "utf8")).toContain(chart);
  }, 30_000);

  it("runs a sweep dry run through the bundle, which selects nothing for a Broken Page", () => {
    const { status, stdout, stderr } = codewiki(["sweep", "--json", "--source", "repo"], dir);
    expect(stderr).toBe("");
    expect(status).toBe(0);
    const report = SweepReportSchema.parse(JSON.parse(stdout));
    expect(report).toMatchObject({ mode: "dry-run", run: null, authority: "unattended" });
    expect(report.selection.selected).toEqual([]);
  });

  it("runs a pr dry run through the bundle, which would add the Routing map and hygiene files", () => {
    const { status, stdout, stderr } = codewiki(["pr", "--dry-run", "--source", "repo"], dir);
    expect(stderr).toBe("");
    expect(status).toBe(0);
    expect(stdout).toContain("Would commit 3 files");
    expect(stdout).toContain("?? .codewiki/index.json (CodeWiki writes it first)");
  });

  it("refuses a bare reserved name that is also a directory, naming both ways out", () => {
    const { status, stderr } = codewiki(["status"], dir);
    expect(status).toBe(1);
    expect(stderr).toContain("codewiki status --source .");
    expect(stderr).toContain("codewiki serve status");
  });

  it("runs the command when the line is not one the launcher could take", () => {
    // --source makes the line the command's, so the `status` directory beside
    // it no longer makes it ambiguous.
    const { status, stdout } = codewiki(["status", "--source", "repo"], dir);
    expect(status).toBe(0);
    expect(stdout).toContain("CodeWiki status");
  });

  // Four packaged CLI launches exercise Workspace writes, reads, and refusals.
  it("adds an External to a Workspace map through the bundle, marked unverified, and shows it", async () => {
    // A save location reached by its path; the home dir, where its lock lives, is the scratch dir's.
    const saved = join(dir, "saved");
    await mkdir(saved, { recursive: true });
    await writeFile(
      join(saved, "workspace.json"),
      JSON.stringify({ version: 1, id: "ws1", name: "Shop", members: [], createdAt: "2026-12-04T00:00:00.000Z" }),
    );
    const env = { HOME: join(dir, "home"), USERPROFILE: join(dir, "home"), CODEWIKI_WORKSPACE_DIR: saved };
    const added = codewiki(["workspace-map", "external", "add", "sqs:orders", "--kind", "queue", "--name", "Orders", "--source", "repo"], dir, env);
    expect(added.stderr).toBe("");
    expect(added.status).toBe(0);
    const shown = codewiki(["workspace-map", "show", "--json", "--source", "repo"], dir, env);
    expect(shown.status).toBe(0);
    expect(JSON.parse(shown.stdout)).toMatchObject({ status: "ok", externals: [{ key: "sqs:orders", unverified: true }] });
    // Once a person approved it (the app drops the mark), the CLI will not remove it.
    const file = join(saved, "workspace-map.json");
    const text = await readFile(file, "utf8");
    await writeFile(file, text.replace(/,\n\s*"unverified": true/, ""));
    const refused = codewiki(["workspace-map", "external", "remove", "sqs:orders", "--source", "repo"], dir, env);
    expect(refused.status).toBe(2);
    expect(refused.stderr).toContain("a person removes it, in the app");
    const unset = codewiki(["workspace-map", "--source", "repo"], dir, { ...env, CODEWIKI_WORKSPACE_DIR: "" });
    expect(unset.status).toBe(78);
    expect(unset.stderr).toContain("No Workspace is configured");
  }, 20_000);

  it("keeps --help on the launcher, naming the commands", () => {
    const { status, stdout } = codewiki(["--help"], dir);
    expect(status).toBe(0);
    expect(stdout).toContain("codewiki <command>");
    expect(stdout).toContain("status");
    expect(stdout).toContain("workspace-impact");
  });

  describe("Workspace impact", () => {
    let impactRoot: string;
    let fixture: Awaited<ReturnType<typeof createImpactTransportFixture>>;
    let env: Record<string, string>;
    const seeds = () => [
      { kind: "file", path: transportRoute },
      { kind: "symbol", path: transportRoute, symbol: "GET" },
      { kind: "feature", featureId: fixture.providerFeature.featureId },
    ];
    const seedRequest = () => ({ kind: "seeds", seeds: seeds() });
    const request = (input: unknown = seedRequest(), limits?: object) => ({
      version: 1, workspaceId: fixture.workspace.id, member: fixture.member, input, limits,
    });
    const http = (body: unknown) => new Request("http://localhost/api/workspaces/impact", {
      method: "POST", headers: { host: "localhost", origin: "http://localhost" }, body: JSON.stringify(body),
    });
    const cli = (args: string[], stdin?: string) => codewiki(["workspace-impact", ...args], impactRoot, env, stdin);
    const cliSummary = (args: string[], stdin?: string, opts: string[] = []) =>
      cli(["summary", "--member", fixture.member, ...opts, ...args], stdin);
    const parseSummary = (result: ReturnType<typeof cli>) => {
      expect([0, 3]).toContain(result.status);
      expect(result.stderr).toBe("");
      expect(result.stdout.trimEnd().split(/\r?\n/)).toHaveLength(1);
      return WorkspaceImpactSummarySchema.parse(JSON.parse(result.stdout));
    };

    beforeAll(async () => {
      impactRoot = join(dir, "impact");
      const user = join(impactRoot, "home");
      await mkdir(user, { recursive: true });
      vi.stubEnv("HOME", user);
      vi.stubEnv("USERPROFILE", user);
      fixture = await createImpactTransportFixture(impactRoot);
      env = {
        HOME: user, USERPROFILE: user, CODEWIKI_WORKSPACE_DIR: fixture.location,
        CODEWIKI_TARGET: fixture.outside, CODEWIKI_WIKI_DIR: join(fixture.outside, ".codewiki"),
      };
    });

    afterAll(() => {
      vi.unstubAllEnvs();
    });

    // Two packaged CLI launches and two HTTP requests each analyze real Git checkouts.
    it("expands an issued item in a second standalone process with the same summary and detail as HTTP", async () => {
      const first = cliSummary(["seeds", "-"], JSON.stringify(seeds()), ["--workspace", "saved", "--json"]);
      const shown = parseSummary(first);
      const response = await impactSummary(http(request()));
      expect(response.status).toBe(200);
      expect(shown).toEqual(await response.json());
      expect(shown.members).toHaveLength(2);
      const id = shown.items.find(({ reach }) => reach === "expanded")!.id;
      expect(shown.context).not.toBeNull();

      const contextFile = join(impactRoot, "context.json");
      await writeFile(contextFile, JSON.stringify(shown.context));
      const second = cli(["detail", "--context", contextFile, id]);
      expect(second.status).toBe(0);
      expect(second.stderr).toBe("");
      const expanded = WorkspaceImpactDetailSchema.parse(JSON.parse(second.stdout));
      const responseDetail = await impactDetail(http({ version: 1, workspaceId: shown.workspaceId, context: shown.context, ids: [id] }));
      expect(responseDetail.status).toBe(200);
      expect(expanded).toEqual(await responseDetail.json());
      expect(expanded.evidence.some(({ kind }) => kind === "package-dependency" || kind === "http-observation")).toBe(true);
      expect(first.stdout + second.stdout).not.toContain(transportSecret);
      expect(first.stdout + second.stdout).not.toContain(fixture.outside);
      expect(first.stdout + second.stdout).not.toContain("function GET");
    }, 20_000);

    it("shares the exact compact contract, refusal and partial result across packaged CLI, HTTP and MCP", async () => {
      const server = new McpServer({ name: "impact", version: "1" });
      registerWorkspaceImpactTools(server, true);
      const client = new Client({ name: "review", version: "1" });
      const [a, b] = InMemoryTransport.createLinkedPair();
      vi.stubEnv("CODEWIKI_WORKSPACE_DIR", fixture.location);
      try {
        await Promise.all([client.connect(a), server.connect(b)]);
        const signals = { risk: "http" };
        const input = { kind: "diff", base: fixture.base, source: "external", diff: fixture.diff };
        const first = cli(["auto", "--member", fixture.member, "--signals", JSON.stringify(signals),
          "diff", fixture.base, "external", "-"], fixture.diff);
        expect(first.status).toBe(3);
        const hint = ImpactHintSchema.parse(JSON.parse(first.stdout));
        expect(hint).toMatchObject({ requested: "auto", selected: "hint", reason: "contract", status: "partial" });
        const args = { version: 1, mode: "auto", signals, member: fixture.member, input };
        const response = await impactSummary(http({ ...args, workspaceId: fixture.workspace.id }));
        expect(response.status).toBe(200);
        expect(response.headers.get("cache-control")).toBe("no-store");
        expect(await response.json()).toEqual(hint);
        const tool = await client.callTool({ name: "get_workspace_impact_hint", arguments: args });
        expect(tool.isError).toBeFalsy();
        expect(tool.structuredContent).toEqual(hint);
        const ids = hint.candidates.slice(0, 2).map(c => c.id!);
        const include = ["sourceAnchors", "relationshipPaths"];
        const follow = { version: 1, mode: "expand", context: hint.context, ids, include };
        const second = cli(["expand", "--include", include.join(","), "--context", "-", ...ids], JSON.stringify(hint.context));
        expect(second.status).toBe(3);
        const expansion = ImpactExpansionSchema.parse(JSON.parse(second.stdout));
        expect(expansion.items.length).toBeGreaterThan(0);
        expect(await (await impactDetail(http({ ...follow, workspaceId: fixture.workspace.id }))).json()).toEqual(expansion);
        const name = "get_workspace_impact_expansion";
        expect((await client.callTool({ name, arguments: follow })).structuredContent).toEqual(expansion);
        expect(first.stdout + second.stdout).not.toContain(transportSecret);
        const invalid = { ...follow, ids: ["c_" + "0".repeat(24)] };
        expect((await impactDetail(http({ ...invalid, workspaceId: fixture.workspace.id }))).status).toBe(400);
        expect(cli(["expand", "--context", "-", ...invalid.ids], JSON.stringify(hint.context)).status).toBe(64);
        expect(await client.callTool({ name, arguments: invalid })).toMatchObject({
          isError: true, _meta: { "codewiki/workspace-impact-error": { code: "bad-request" } },
        });
      } finally {
        await Promise.all([client.close(), server.close()]);
      }
    }, 40_000);

    // Three packaged CLI launches and two HTTP requests analyze Git commits and diffs.
    it("matches HTTP for explicit commits and for a provenance-bearing diff from file or stdin", async () => {
      const commitRequest = { kind: "commits", base: fixture.base, head: fixture.head } satisfies ImpactInput;
      const commitCli = parseSummary(cliSummary(["commits", fixture.base, fixture.head]));
      expect(commitCli.input).toEqual(commitRequest);
      expect(commitCli).toEqual(await (await impactSummary(http(request(commitRequest)))).json());

      const diffRequest = { kind: "diff", base: fixture.base, source: "external", diff: fixture.diff } satisfies ImpactInput;
      const diffFile = join(impactRoot, "orders.diff");
      await writeFile(diffFile, fixture.diff);
      const file = cliSummary(["diff", fixture.base, "external", diffFile]);
      const stdin = cliSummary(["diff", fixture.base, "external", "-"], fixture.diff);
      const parsed = parseSummary(file);
      expect(parsed.input).toMatchObject({ kind: "diff", source: "external", base: fixture.base });
      expect(stdin).toEqual(file);
      expect(parsed).toEqual(await (await impactSummary(http(request(diffRequest)))).json());
    }, 20_000);

    // Three packaged CLI launches and their HTTP counterparts exercise separate analysis limits.
    it("reports deadline and output truncation consistently through HTTP and the bundled CLI", async () => {
      const deadline = { timeMs: 1 };
      const timed = cliSummary(["seeds", "-"], JSON.stringify(seeds()), ["--limits", JSON.stringify(deadline)]);
      expect(timed.status).toBe(3);
      const timedResult = parseSummary(timed);
      expect(timedResult).toMatchObject({ context: null, coverage: [expect.objectContaining({ code: "analysis-deadline" })] });
      const timedHttp = await (await impactSummary(http(request(seedRequest(), deadline)))).json();
      expect([null, timedHttp.workspaceId]).toContain(timedResult.workspaceId);
      expect(timedResult).toEqual({ ...timedHttp, workspaceId: timedResult.workspaceId });

      const limits = { items: 1, summaryBytes: 12288, detailItems: 0, detailBytes: 1024 };
      const short = cliSummary(["seeds", "-"], JSON.stringify(seeds()), ["--limits", JSON.stringify(limits)]);
      expect(short.status).toBe(3);
      expect(Buffer.byteLength(short.stdout.trimEnd())).toBeLessThanOrEqual(limits.summaryBytes);
      const shown = parseSummary(short);
      expect(shown.items).toHaveLength(1);
      expect(shown.omittedItems).toBeGreaterThan(0);
      expect(shown).toEqual(await (await impactSummary(http(request(seedRequest(), limits)))).json());

      const ids = [shown.items[0]!.id];
      const detailed = cli(["detail", "--context", "-", ...ids], JSON.stringify(shown.context));
      expect(detailed.status).toBe(3);
      expect(detailed.stderr).toBe("");
      expect(Buffer.byteLength(detailed.stdout.trimEnd())).toBeLessThanOrEqual(limits.detailBytes);
      const detail = WorkspaceImpactDetailSchema.parse(JSON.parse(detailed.stdout));
      expect(detail.omittedEvidence).toBeGreaterThan(0);
      expect(detail).toEqual(await (await impactDetail(http({ version: 1, workspaceId: shown.workspaceId, context: shown.context, ids }))).json());
    }, 20_000);

    // Five packaged CLI startups and an HTTP replay do Git and Workspace reads under CI load.
    it("refuses copied Workspace definitions, invalid refs, forged IDs and stale evidence", async () => {
      const copied = join(impactRoot, "copied");
      await mkdir(copied);
      await copyFile(join(fixture.location, "workspace.json"), join(copied, "workspace.json"));
      const wrong = cliSummary(["seeds", "-"], JSON.stringify(seeds()), ["--workspace", copied]);
      expect(wrong.status).toBe(2);
      expect(JSON.parse(wrong.stdout)).toMatchObject({ version: 1, error: { code: "conflict" } });
      expect(wrong.stderr).toContain("does not match the registered Workspace");
      const unknown = cliSummary(["commits", "unknown-ref", "HEAD"]);
      expect(unknown.status).toBe(64);
      expect(JSON.parse(unknown.stdout)).toMatchObject({ error: { code: "bad-request" } });

      const shown = parseSummary(cliSummary(["seeds", "-"], JSON.stringify(seeds())));
      const invalid = cli(["detail", "--context", "-", "ii_" + "0".repeat(64)], JSON.stringify(shown.context));
      expect(invalid.status).toBe(64);
      expect(JSON.parse(invalid.stdout)).toMatchObject({ error: { code: "bad-request" } });

      await appendFile(join(fixture.consumer, "client.ts"), "\n// New checkout evidence.\n");
      const ids = [shown.items[0]!.id];
      const stale = cli(["detail", "--context", "-", ...ids], JSON.stringify(shown.context));
      expect(stale.status).toBe(2);
      const api = await impactDetail(http({ version: 1, workspaceId: shown.workspaceId, context: shown.context, ids }));
      expect(api.status).toBe(409);
      expect(JSON.parse(stale.stdout)).toMatchObject({ error: { code: "conflict", message: (await api.json()).error } });
    }, 20_000);
  });
});
