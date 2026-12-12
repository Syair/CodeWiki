/**
 * The packaging seam: what leaves this tree as a tarball.
 *
 * Everything asserted here is invisible to module-level tests — which entry
 * points exist, what they do on a Node below the declared floor, that the
 * package stays off the npm registry, and which files the runner even collects.
 * Its failure mode is always the same: green suite, broken install.
 *
 * This file also demonstrates its own subject — under the previous vitest
 * `include` (`src/**` only) it would not have been collected at all.
 */

import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  statSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parse as parseYaml } from "yaml";

import { PHASE_DEVELOPMENT_SERVER, PHASE_PRODUCTION_BUILD } from "next/constants";
import { revalidateBundledPage } from "@/test/bundled-cli";
import { expectMermaidSave } from "@/test/mcp-mermaid-save";
import { startPackagedServer } from "@/test/packaged-server";
import { splitPage } from "@/lib/wiki/page/frontmatter";
import { reviewOf } from "@/lib/wiki/refresh/refresh-evidence";
import { readerCheckoutToken } from "@/lib/wiki/workspace/checkout-token";
import { PROJECT_CHECKOUT_HEADER } from "@/lib/http/project-header";
import { newPageId } from "@/lib/wiki/page/id";
import { scratchDir } from "@/test/scratch-dir";
import config from "../next.config";
import { DIST_DIR, distBundle, locateBundle } from "../bin/dist-layout.mjs";
import { grammarSearchPaths } from "../src/lib/code/treesitter";
import { JSDOM_RUNTIME_PACKAGE, MERMAID_RENDER_PACKAGES, mermaidAliasTarget } from "./mermaid-runtime-packages.mjs";
import vitestConfig from "../vitest.config";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const nextConfig = config(PHASE_PRODUCTION_BUILD);

type PackageManifest = {
  name: string;
  engines: { node: string };
  dependencies?: Record<string, string>;
  scripts: Record<string, string | undefined>;
  bin: Record<string, string>;
  files: string[];
  private?: boolean;
  publishConfig?: unknown;
};

const pkg = JSON.parse(
  readFileSync(join(root, "package.json"), "utf8"),
) as PackageManifest;

type Workflow = {
  on: { pull_request: unknown; push: { branches: string[] } };
  jobs: Record<
    string,
    {
      "runs-on": string;
      strategy?: { matrix: { os: string[] } };
      steps: { uses?: string; run?: string; with?: Record<string, unknown> }[];
    }
  >;
};

/** Exit status + stderr of a bin script, without throwing on a nonzero exit. */
function runNode(args: string[], cwd: string) {
  try {
    execFileSync(process.execPath, args, { cwd, encoding: "utf8", stdio: "pipe" });
    return { status: 0, stderr: "" };
  } catch (err) {
    const failure = err as { status: number | null; stderr: string };
    return { status: failure.status, stderr: failure.stderr };
  }
}

/** A throwaway package root holding just the bin scripts — no dist/. */
function fakePackageRoot() {
  const dir = mkdtempSync(join(tmpdir(), "codewiki-pkg-"));
  mkdirSync(join(dir, "bin"));
  // The bins import private modules beside them and read package.json (the
  // Node floor). npm's `files: ["bin"]` ships the whole directory beside the
  // manifest, so the fixture mirrors that layout.
  for (const name of readdirSync(join(root, "bin"))) {
    copyFileSync(join(root, "bin", name), join(dir, "bin", name));
  }
  copyFileSync(join(root, "package.json"), join(dir, "package.json"));
  return dir;
}

/**
 * `process.versions.node` is read-only, so the guard can only be exercised by
 * redefining it in a module preloaded ahead of the entry point.
 */
function pretendNodeIs(version: string, dir: string) {
  const preload = join(dir, "pretend-node-version.mjs");
  writeFileSync(
    preload,
    `Object.defineProperty(process.versions, "node", { value: ${JSON.stringify(version)} });\n`,
  );
  return ["--import", pathToFileURL(preload).href];
}

describe("declared Node floor", () => {
  it("matches the floor the bundled Next requires", () => {
    expect(pkg.engines.node).toBe(">=20.9.0");
  });

  it.each(["bin/codewiki.mjs", "bin/codewiki-mcp.mjs"])(
    "%s refuses a below-floor Node by name instead of crashing later",
    (bin) => {
      const dir = fakePackageRoot();
      const { status, stderr } = runNode(
        [...pretendNodeIs("20.5.0", dir), join(dir, bin)],
        dir,
      );

      expect(status).toBe(1);
      expect(stderr).toContain("Node 20.9 or newer, found 20.5.0");
    },
  );

  it("refuses it for a headless command too, before the CLI bundle loads", () => {
    const dir = fakePackageRoot();
    const { status, stderr } = runNode(
      [...pretendNodeIs("20.5.0", dir), join(dir, "bin", "codewiki.mjs"), "status", "--json"],
      dir,
    );

    expect(status).toBe(1);
    expect(stderr).toContain("Node 20.9 or newer, found 20.5.0");
  });
});

describe("dist/ assembly", () => {
  it("is private, so `npm publish` refuses it and no pack hook rebuilds dist/", () => {
    // CodeWiki is no longer published to npm: it runs from a clone after
    // `pnpm build:dist`. `files` stays because the clean-install test below
    // still cuts a tarball locally to prove dist/ runs outside this tree.
    expect(pkg.private).toBe(true);
    expect(pkg.publishConfig).toBeUndefined();
    for (const hook of ["prepack", "prepublishOnly", "prepublish", "publish", "postpublish"]) {
      expect(pkg.scripts[hook], hook).toBeUndefined();
    }
  });

  it("tells the operator the MCP bundle is missing rather than throwing a module error", () => {
    const dir = fakePackageRoot();
    const { status, stderr } = runNode([join(dir, "bin", "codewiki-mcp.mjs")], dir);

    expect(status).toBe(1);
    expect(stderr).toContain("MCP bundle missing");
    expect(stderr).toContain("pnpm build:dist");
    expect(stderr).not.toContain("ERR_MODULE_NOT_FOUND");
  });

  it("tells the operator the CLI bundle is missing rather than throwing a module error", () => {
    const dir = fakePackageRoot();
    const { status, stderr } = runNode([join(dir, "bin", "codewiki.mjs"), "status"], dir);

    expect(status).toBe(1);
    expect(stderr).toContain("CLI bundle missing");
    expect(stderr).toContain("pnpm build:dist");
    expect(stderr).not.toContain("ERR_MODULE_NOT_FOUND");
  });

  it("builds the CLI bundle before the MCP build's gate, which checks it", () => {
    expect(pkg.scripts["build:dist"]).toContain(
      "node scripts/build-cli.mjs && node scripts/build-mcp.mjs",
    );
    const source = readFileSync(join(root, "scripts", "build-mcp.mjs"), "utf8");
    expect(source).toContain('distBundle(root, "cli")');
  });

  it("fails the build when the assembled dist is incomplete", () => {
    // Source-level pin: build-mcp.mjs resolves dist/ from its own location, so
    // the gate can't be pointed at a fixture — but it must keep naming every
    // artifact bin/ depends on.
    const source = readFileSync(join(root, "scripts", "build-mcp.mjs"), "utf8");

    expect(source).toContain('distBundle(root, "server")');
    expect(source).toContain('join(root, DIST_DIR, ".next", "static")');
    expect(source).toContain("build-mcp: incomplete dist");
    expect(source).toContain("process.exit(1)");
  });

  it("vendors the tree-sitter runtime where the packaged MCP bundle probes for it", () => {
    // The vendor destination and the probe are the whole contract: moving one
    // without the other breaks every symbol citation on a published install,
    // and nothing else in the suite can see it.
    const build = readFileSync(join(root, "scripts", "build-mcp.mjs"), "utf8");
    const vendored = join(root, DIST_DIR, "node_modules");
    expect(build).toMatch(/join\(\s*root,\s*DIST_DIR,\s*"node_modules"\s*\)/);

    // The packaged bundles run with cwd at the target repository, so only
    // the module-relative probes can find the vendored runtime.
    const rel = "web-tree-sitter/web-tree-sitter.wasm";
    for (const bundle of ["mcp", "cli"] as const) {
      const probes = grammarSearchPaths("/elsewhere", dirname(distBundle(root, bundle)), rel);
      expect(probes).toContain(join(vendored, rel));
    }
  });

  it("finds the MCP bundle Ask spawns from the cwd the published web server runs in", () => {
    // The launcher runs the standalone server with cwd at dist/ (and its
    // server.js chdirs there itself), so Ask resolves the bundle from inside
    // dist/, not from the package root a dev server runs in.
    const launcher = readFileSync(join(root, "bin", "codewiki.mjs"), "utf8");
    expect(launcher).toContain("cwd: join(pkgRoot, DIST_DIR)");

    const pkgRoot = mkdtempSync(join(tmpdir(), "codewiki-pkg-"));
    for (const bundle of ["server", "mcp"] as const) {
      mkdirSync(dirname(distBundle(pkgRoot, bundle)), { recursive: true });
      writeFileSync(distBundle(pkgRoot, bundle), "");
    }
    expect(locateBundle(join(pkgRoot, DIST_DIR), "mcp")).toBe(distBundle(pkgRoot, "mcp"));
    expect(locateBundle(pkgRoot, "mcp")).toBe(distBundle(pkgRoot, "mcp"));
    expect(locateBundle(join(pkgRoot, DIST_DIR), "cli")).toBeNull();
  });

  it("keeps the publishing machine's platform out of the tarball", () => {
    expect(nextConfig.images?.unoptimized).toBe(true);

    // Same constraint as above — prepare-standalone is repo-root-bound.
    const source = readFileSync(join(root, "scripts", "prepare-standalone.mjs"), "utf8");
    expect(source).toContain('for (const pkg of ["sharp", "@img"])');
    expect(source).toContain('rm(join(dist, "node_modules", pkg)');
  });

  it("compiles the e2e profile's model endpoint into the development server only (COD-312)", () => {
    expect(nextConfig.compiler?.defineServer).toEqual({ __CODEWIKI_TEST_ENDPOINTS__: false });
    expect(config(PHASE_DEVELOPMENT_SERVER).compiler?.defineServer).toEqual({ __CODEWIKI_TEST_ENDPOINTS__: true });
  });

  it("limits the route cache workaround to Windows development restarts", () => {
    const dev = config(PHASE_DEVELOPMENT_SERVER);
    expect(dev.experimental?.turbopackFileSystemCacheForDev).toBe(process.platform === "win32" ? false : undefined);
    expect(nextConfig.experimental?.turbopackFileSystemCacheForDev).toBeUndefined();
    expect(nextConfig.experimental?.turbopackFileSystemCacheForBuild).toBeUndefined();
  });

  it("keeps Mermaid external so server validation initializes DOMPurify after JSDOM", () => {
    expect(nextConfig.serverExternalPackages).toEqual(
      expect.arrayContaining(["web-tree-sitter", ...MERMAID_RENDER_PACKAGES]),
    );
    for (const name of MERMAID_RENDER_PACKAGES) {
      expect(pkg.dependencies).toHaveProperty(name);
    }
  });
});

// The dist CI job supplies the built files and a registry connection. Unit
// runs can exercise bundle validation without rebuilding Next or installing a tarball.
/**
 * The installed web app answers the /api routes the UI calls: Next's route
 * runtime, MDX compilation and Shiki all load from the tarball (COD-328).
 * Runs after expectMermaidSave, which leaves `request-routing` in `target`.
 */
async function expectPackagedWebApp(installed: string, target: string, node: string) {
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(target, "empty.gitconfig") };
  const git = (...args: string[]) => execFileSync("git", args, { cwd: target, env, stdio: "pipe" });
  writeFileSync(join(target, "routing.ts"), "export const route = (path: string) => path;\n");
  git("add", "routing.ts");
  git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-q", "-m", "routing");

  const server = await startPackagedServer(installed, target, join(target, "state"), node);
  try {
    const agents = await server.get("/api/agents");
    expect(agents.status, server.log()).toBe(200);
    expect(await agents.json()).toHaveProperty("agents");

    const source = await server.get("/api/source?path=routing.ts&lines=1-1");
    expect(source.status, server.log()).toBe(200);
    expect((await source.json()).linesHtml[0]).toContain("--shiki-light");

    const wikiDir = join(target, ".codewiki");
    const page = join(wikiDir, "request-routing.mdx");
    const revalidate = async () => {
      const text = readFileSync(page, "utf8");
      const review = await reviewOf(text, splitPage(text)!.frontmatter, target);
      const checkout = await readerCheckoutToken({ cwd: target, wikiDir });
      return server.post("/api/revalidate/page", { slug: "request-routing", review }, { [PROJECT_CHECKOUT_HEADER]: checkout });
    };
    expect((await server.post("/api/revalidate/page", { slug: "request-routing" })).status).toBe(409);
    const valid = await revalidate();
    expect(valid.status, server.log()).toBe(200);
    expect(await valid.json()).toMatchObject({ status: "revalidated", slug: "request-routing" });

    writeFileSync(page, readFileSync(page, "utf8").replace("A --> B", "A -- broken"));
    const broken = await revalidate();
    expect(broken.status, server.log()).toBe(409);
    expect(await broken.json()).toMatchObject({
      status: "invalid",
      errors: [expect.stringMatching(/Mermaid "Request path": Parse error on line/i)],
    });

    // This checkout did not exist at build time. The same installed server
    // must resolve the current project on each request, even after it gains
    // a Project id and while another project stays registered.
    const runtime = join(target, "runtime");
    const runtimeWiki = join(runtime, ".codewiki");
    mkdirSync(runtimeWiki, { recursive: true });
    for (const route of ["/api/projects", "/api/projects/current"]) {
      expect((await server.post(route, { path: runtime })).ok, server.log()).toBe(true);
    }
    const policy = join(runtimeWiki, "policy.json");
    for (const id of [null, newPageId()]) {
      if (id) writeFileSync(policy, JSON.stringify({ project: { id } }));
      const setup = await server.get("/wiki/models?returnTo=%2Fwiki%2Fplan");
      expect(setup.status, server.log()).toBe(200);
      expect(new URL(setup.url).pathname).toBe(id ? `/p/${id}/wiki/models` : "/wiki/models");
      const html = await setup.text();
      expect(html).toContain("Return to task");
      expect(html).toContain(await readerCheckoutToken({ cwd: runtime, wikiDir: runtimeWiki }));
    }
    const workspace = await server.get("/models?returnTo=%2Fw%2Fshop%2Fask");
    expect(new URL(workspace.url).pathname).toBe("/models");
    expect(await workspace.text()).toContain("Workspace Ask");
  } finally {
    await server.stop();
  }
}

it.skipIf(process.env.CODEWIKI_REQUIRE_STANDALONE !== "1")(
  "forwards Mermaid aliases, and saves and Revalidates a Page through the MCP server, CLI and web app of a clean npm install of the tarball",
  async () => {
    expect(existsSync(distBundle(root, "mcp")), "Run pnpm build:dist before packing").toBe(true);
    const install = await scratchDir("codewiki-npm-install-");
    // Invoke npm's JS entry on Windows so a timeout terminates npm itself and
    // releases its handles on the scratch directory.
    const [npm, ...npmArgs] = process.platform === "win32"
      ? [process.execPath, join(dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js")]
      : ["npm"];
    try {
      const [{ filename }] = JSON.parse(execFileSync(npm, [...npmArgs,
        "pack", "--ignore-scripts", "--json", "--pack-destination", install,
      ], {
        cwd: root, encoding: "utf8", timeout: 60_000,
      })) as [{ filename: string }];
      writeFileSync(join(install, "package.json"), '{"private":true}\n');
      execFileSync(npm, [...npmArgs, "install", "--no-audit", "--no-fund", join(install, filename)], {
        cwd: install, stdio: "pipe", timeout: 240_000,
      });

      const installed = join(install, "node_modules", ...pkg.name.split("/"));
      expect(existsSync(join(installed, DIST_DIR, ".next", "static"))).toBe(true);
      expect(existsSync(join(installed, DIST_DIR, "node_modules", "web-tree-sitter", "web-tree-sitter.wasm"))).toBe(true);

      const nextRoot = join(installed, DIST_DIR, ".next");
      const aliasRoot = join(nextRoot, "node_modules");
      const runtimeCopies = [...MERMAID_RENDER_PACKAGES, "jsdom"];
      const topLevelPackages = readdirSync(join(installed, DIST_DIR, "node_modules"));
      expect(topLevelPackages.filter((name) => runtimeCopies.includes(name) || mermaidAliasTarget(name)))
        .toEqual([]);
      const aliasNames = readdirSync(aliasRoot);
      expect(aliasNames.filter((name) => runtimeCopies.includes(name))).toEqual([]);
      const aliases = aliasNames.flatMap((name) => {
        const target = mermaidAliasTarget(name);
        return target ? [{ name, target }] : [];
      });
      expect(aliases.map(({ target }) => target).sort()).toEqual([...MERMAID_RENDER_PACKAGES].sort());
      for (const { name, target } of aliases) {
        expect(readdirSync(join(aliasRoot, name)).sort()).toEqual([
          target === JSDOM_RUNTIME_PACKAGE ? "index.cjs" : "index.mjs", "package.json",
        ]);
      }

      const nodes = new Set([process.execPath, process.env.CODEWIKI_PACKAGED_NODE ?? process.execPath]);
      for (const [index, node] of [...nodes].entries()) {
        execFileSync(node, ["--input-type=module", "--eval", `
          import assert from "node:assert/strict";
          import { createRequire } from "node:module";
          const require = createRequire(import.meta.url);
          for (const { name, target } of ${JSON.stringify(aliases)}) {
            if (target === ${JSON.stringify(JSDOM_RUNTIME_PACKAGE)}) assert.equal(require(name), require(target));
            else assert.equal((await import(name)).default, (await import(target)).default);
          }
        `], { cwd: nextRoot, stdio: "pipe" });

        const target = join(install, `target-${index}`);
        await expectMermaidSave(join(installed, pkg.bin["codewiki-mcp"]), target, node);
        expect(revalidateBundledPage(distBundle(installed, "cli"), target, "request-routing", node))
          .toContain("Revalidated request-routing at");
        await expectPackagedWebApp(installed, target, node);
      }
    } finally {
      await rm(install, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
  },
  330_000,
);

describe("test artifacts excluded from the tarball", () => {
  // `npm pack --ignore-scripts --dry-run` once showed dist/e2e/*.spec.ts,
  // dist/playwright.config.ts, dist/pnpm-workspace.yaml, and dist/screenshots/
  // (~730 KB of PNGs) in the published tree — outputFileTracingExcludes had no
  // entry for e2e/screenshots/test artifacts, so Next's tracer (which sweeps
  // whole directories once it sees fs calls against dynamic paths) pulled them
  // into .next/standalone, and prepare-standalone.mjs copies that wholesale.
  const distDir = join(root, "dist");

  function findSpecFiles(dir: string): string[] {
    const found: string[] = [];
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      // node_modules can be huge and never contains our specs — skip it for speed.
      if (entry.isDirectory()) {
        if (entry.name === "node_modules") continue;
        found.push(...findSpecFiles(join(dir, entry.name)));
      } else if (entry.name.endsWith(".spec.ts")) {
        found.push(join(dir, entry.name));
      }
    }
    return found;
  }

  // dist/ is assembled by `pnpm build:dist` and shared across local runs — this
  // test reads whatever is already there rather than building it. A tree left
  // by an older layout therefore says nothing about the excludes above, and
  // failing on it sends the reader after a defect that is not in their working
  // copy. prepare-standalone stamps each build, so staleness is a skip (with a
  // rebuild to run) and only a current dist/ is held to the assertions.
  const stamp = join(distDir, ".codewiki-build.json");
  /** Inputs that decide what lands in dist/: a stamp older than these proves nothing. */
  const excludeInputs = ["next.config.ts", "package.json", "scripts/prepare-standalone.mjs"];
  const distIsCurrent = (() => {
    if (!existsSync(distDir) || !existsSync(stamp)) return false;
    const builtAt = statSync(stamp).mtimeMs;
    return excludeInputs.every((rel) => statSync(join(root, rel)).mtimeMs <= builtAt);
  })();

  it.skipIf(!distIsCurrent)(
    "leaves e2e specs, screenshots, and Playwright config out of dist/",
    () => {
      expect(existsSync(join(distDir, "e2e"))).toBe(false);
      expect(existsSync(join(distDir, "screenshots"))).toBe(false);
      expect(existsSync(join(distDir, "playwright.config.ts"))).toBe(false);
      expect(existsSync(join(distDir, "pnpm-workspace.yaml"))).toBe(false);
      for (const checkout of ["src", "docs", "scripts", "e2e", ".gitignore"]) {
        expect(existsSync(join(distDir, checkout)), checkout).toBe(false);
      }
      expect(findSpecFiles(distDir)).toEqual([]);
    },
  );

  it("copies only the server's runtime out of the standalone tree", () => {
    // Tracing sweeps the project root into .next/standalone, and the excludes
    // can no longer name its directories (next.config.ts), so this copy is
    // what keeps e2e/, screenshots/, src/ and docs/ out of dist/.
    const source = readFileSync(join(root, "scripts", "prepare-standalone.mjs"), "utf8");
    expect(source).toContain('const STANDALONE_RUNTIME = [".next", "node_modules", "package.json", "server.js"];');
    expect(source).not.toMatch(/cp\(standalone, dist/);
  });

  it("names no tracing exclude a dependency could also contain (COD-328)", () => {
    // Turbopack matches an exclude anywhere in a traced path: "./dist/**"
    // removed node_modules/next/dist, and with it every /api route's runtime.
    const excludes = nextConfig.outputFileTracingExcludes?.["*"] ?? [];
    const runtime = new Set(MERMAID_RENDER_PACKAGES.map((name) => `./node_modules/${name}/**`));
    for (const pattern of excludes) {
      expect(runtime.has(pattern) || /^\.\/\.[^/*]+\/\*\*$/.test(pattern), pattern).toBe(true);
    }
  });
});

describe("local verification", () => {
  // A `pnpm <script>` that might reinstall a few hundred packages first — or,
  // with no TTY to prompt on, abort before running the check at all — is
  // verification you cannot rely on (AUD-018). With `nodeLinker: hoisted` pnpm's
  // up-to-date check drifts permanently and no install clears it, so the check
  // is off and installing is always explicit.
  const workspace = parseYaml(
    readFileSync(join(root, "pnpm-workspace.yaml"), "utf8"),
  ) as { nodeLinker?: string; verifyDepsBeforeRun?: unknown };

  it("never installs on the way to running a script", () => {
    expect(workspace.verifyDepsBeforeRun).toBe(false);
  });

  it("keeps the hoisted layout the setting exists because of", () => {
    // If this ever goes back to the default linker, revisit the line above —
    // the drift is a property of the hoisted tree.
    expect(workspace.nodeLinker).toBe("hoisted");
  });

  it("offers the whole gate as one command", () => {
    // So "did I break anything?" has a single answer that matches CI, rather
    // than three commands a contributor has to remember in order.
    const steps = (pkg.scripts.verify ?? "").split("&&").map((step) => step.trim());
    expect(steps).toEqual(expect.arrayContaining(["pnpm lint", "pnpm typecheck", "pnpm test"]));
  });
});

describe("test collection", () => {
  // An explicit `include` replaces vitest's default glob, so a pattern that
  // misses a file reports the same green summary as if it had passed. The suite
  // is split into a node project and a jsdom one (AUD-004) — which doubles the
  // number of globs that can silently omit a file.
  // `projects` is typed as a union that admits a glob string. Ours are all
  // inline objects, and this file asserts the shape of the config we wrote, so
  // read them as that.
  type InlineProject = {
    test?: { name?: string; environment?: string; include?: string[] };
  };
  const projects = (vitestConfig.test?.projects ?? []) as InlineProject[];
  const included = (name: string): string[] => {
    const project = projects.find((entry) => entry.test?.name === name);
    expect(project, `no vitest project named "${name}"`).toBeDefined();
    return project!.test?.include ?? [];
  };

  it("collects tests for the build scripts and the bin shims", () => {
    expect(included("node")).toContain("scripts/**/*.test.ts");
    expect(included("node")).toContain("bin/**/*.test.ts");
    // `files: ["bin"]` ships the directory whole; the tests beside the shims
    // must not ride along into the tarball.
    expect(pkg.files).toContain("!bin/**/*.test.ts");
  });

  it("collects component tests written as .tsx, in a DOM environment", () => {
    const project = projects.find((entry) => entry.test?.name === "dom");

    expect(project?.test?.include).toContain("src/**/*.test.tsx");
    // A `.test.tsx` collected under `environment: "node"` fails on the first
    // `document` reference, which reads as a broken test rather than a
    // misconfigured project.
    expect(project?.test?.environment).toBe("jsdom");
  });

  it("collects every src test in exactly one project", () => {
    // The split is by extension so there is nothing to remember when adding a
    // test — but that only holds if the two globs neither overlap nor leave a
    // gap. `.test.ts` is node's, `.test.tsx` is the DOM's, and nothing claims
    // both.
    expect(included("node")).toContain("src/**/*.test.ts");
    expect(included("node")).not.toContain("src/**/*.test.tsx");
    expect(included("dom")).not.toContain("src/**/*.test.ts");
  });
});

describe("CI workflow", () => {
  const workflow = parseYaml(
    readFileSync(join(root, ".github", "workflows", "ci.yml"), "utf8"),
  ) as Workflow;

  it("runs on every pull request and on main", () => {
    expect(workflow.on).toHaveProperty("pull_request");
    expect(workflow.on.push.branches).toContain("main");
  });

  it("gates lint, typecheck and test on Linux as well as Windows", () => {
    const check = workflow.jobs.check;
    const commands = check.steps.map((step) => step.run).filter(Boolean);

    expect(check.strategy?.matrix.os).toEqual(["ubuntu-latest", "windows-latest"]);
    expect(commands).toContain("pnpm install --frozen-lockfile");
    expect(commands).toContain("pnpm lint");
    expect(commands).toContain("pnpm typecheck");
    expect(commands).toContain("pnpm test");
  });

  it.each([
    // Under CI the golden fails on a shallow checkout instead of skipping, so
    // actions/checkout's default depth of 1 would turn both halves red.
    { job: "check", reader: "the dogfood Freshness golden clones" },
    // The journeys read this repository's own wiki, and every read places the
    // Pages' evidence commits. A depth-1 checkout holds none of
    // them, so every Page would read "fetch full history" and Lag would have
    // no Trunk basis: the e2e suite would drive a clone no reader has.
    { job: "e2e", reader: "every reader surface places evidence in" },
  ] as const)("checks out full history in the $job job, which $reader", ({ job }) => {
    const checkout = workflow.jobs[job].steps.find((step) => step.uses?.startsWith("actions/checkout@"));

    expect(checkout?.with?.["fetch-depth"]).toBe(0);
  });

  it("builds dist/ so a broken bundle can't reach main", () => {
    const commands = workflow.jobs.dist.steps.map((step) => step.run).filter(Boolean);

    expect(commands).toContain("pnpm build:dist");
  });

  it("drives a real browser, which the unit suite cannot", () => {
    // A suite this large going green while the sidebar was unreachable on a
    // phone is the reason this job exists (AUD-004). Installing the browser is
    // half of it: `pnpm test:e2e` on a runner with no Chromium fails in a way
    // that looks like a broken test.
    const steps = workflow.jobs.e2e.steps;
    const install = steps.findIndex((step) => /\bpnpm test:e2e:install\b/.test(step.run ?? ""));
    const tests = steps.findIndex((step) => step.run === "pnpm test:e2e");

    expect(install).toBeGreaterThanOrEqual(0);
    expect(tests).toBeGreaterThan(install);
  });
});

describe("bin line endings", () => {
  // `npm pack` archives the working tree, not the git index — so a checkout
  // made with core.autocrlf=true ships `#!/usr/bin/env node\r` and no POSIX
  // host can exec it. The index here was always LF; only the checkout was not,
  // which is exactly why a green suite on Windows proved nothing.
  const script = join(root, "scripts", "check-bin-eol.mjs");

  it("every shipped bin file is LF", () => {
    for (const rel of Object.values(pkg.bin)) {
      const text = readFileSync(join(root, rel), "utf8");
      expect(text.startsWith("#!"), `${rel} has no shebang`).toBe(true);
      expect(text.includes("\r\n"), `${rel} has CRLF line endings`).toBe(false);
    }
  });

  it("is pinned by .gitattributes so a fresh clone cannot regress", () => {
    const attrs = readFileSync(join(root, ".gitattributes"), "utf8");
    expect(attrs).toMatch(/^\*\s+text=auto\s+eol=lf$/m);
  });

  it("CI runs the gate on Windows as well as Linux, and this checkout passes it", () => {
    // A CRLF checkout only happens on Windows, so a gate run on Linux alone
    // would never see one.
    const workflow = parseYaml(
      readFileSync(join(root, ".github", "workflows", "ci.yml"), "utf8"),
    ) as Workflow;
    const check = workflow.jobs.check;
    expect(check.steps.map((step) => step.run)).toContain("pnpm check:bin-eol");
    expect(check.strategy?.matrix.os).toEqual(expect.arrayContaining(["ubuntu-latest", "windows-latest"]));
    expect(pkg.scripts["check:bin-eol"]).toContain("check-bin-eol");
    expect(() => execFileSync(process.execPath, [script], { cwd: root, stdio: "pipe" })).not.toThrow();
  });

  it("the gate actually fails on a CRLF shebang", () => {
    // Pin the guard itself: a check that cannot fail is not a check. Runs
    // against a copy so the real bin/ is never touched.
    const dir = mkdtempSync(join(tmpdir(), "codewiki-eol-"));
    mkdirSync(join(dir, "bin"));
    mkdirSync(join(dir, "scripts"));
    copyFileSync(script, join(dir, "scripts", "check-bin-eol.mjs"));
    writeFileSync(join(dir, "bin", "fake.mjs"), "#!/usr/bin/env node\r\nexport {};\r\n", "utf8");

    expect(() =>
      execFileSync(process.execPath, [join(dir, "scripts", "check-bin-eol.mjs")], { stdio: "pipe" }),
    ).toThrow(/CRLF|Command failed/);
  });
});
