/**
 * The packaging seam: what leaves this tree as a tarball (ADR-0008).
 *
 * Everything asserted here is invisible to module-level tests — which entry
 * points exist, what they do on a Node below the declared floor, which npm
 * lifecycle hook assembles dist/, and which files the runner even collects.
 * Its failure mode is always the same: green suite, broken install.
 *
 * This file also demonstrates its own subject — under the previous vitest
 * `include` (`src/**` only) it would not have been collected at all.
 */

import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parse as parseYaml } from "yaml";

import nextConfig from "../next.config";
import vitestConfig from "../vitest.config";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));

type PackageManifest = {
  engines: { node: string };
  scripts: Record<string, string | undefined>;
  bin: Record<string, string>;
  files: string[];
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
  for (const rel of Object.values(pkg.bin)) {
    copyFileSync(join(root, rel), join(dir, rel));
  }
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
});

describe("dist/ assembly", () => {
  it("builds on prepack, which `npm pack` runs and `prepublishOnly` does not", () => {
    expect(pkg.scripts.prepack).toBe("pnpm build:dist");
    expect(pkg.scripts.prepublishOnly).toBeUndefined();
  });

  it("tells the operator the MCP bundle is missing rather than throwing a module error", () => {
    const dir = fakePackageRoot();
    const { status, stderr } = runNode([join(dir, "bin", "codewiki-mcp.mjs")], dir);

    expect(status).toBe(1);
    expect(stderr).toContain("MCP bundle missing");
    expect(stderr).toContain("pnpm build:dist");
    expect(stderr).not.toContain("ERR_MODULE_NOT_FOUND");
  });

  it("fails the build when the assembled dist is incomplete", () => {
    // Source-level pin: build-mcp.mjs resolves dist/ from its own location, so
    // the gate can't be pointed at a fixture — but it must keep naming every
    // artifact bin/ depends on.
    const source = readFileSync(join(root, "scripts", "build-mcp.mjs"), "utf8");

    expect(source).toContain('join(root, "dist", "server.js")');
    expect(source).toContain('join(root, "dist", ".next", "static")');
    expect(source).toContain("build-mcp: incomplete dist");
    expect(source).toContain("process.exit(1)");
  });

  it("vendors the tree-sitter runtime where the packaged MCP bundle probes for it", () => {
    // These two literals are the whole contract: moving the vendor destination
    // without moving the probe (or the reverse) breaks every symbol citation on
    // a published install, and nothing else in the suite can see it.
    const build = readFileSync(join(root, "scripts", "build-mcp.mjs"), "utf8");
    const probe = readFileSync(join(root, "src", "lib", "drift", "treesitter.ts"), "utf8");

    expect(build).toMatch(/join\(\s*root,\s*"dist",\s*"node_modules"\s*\)/);
    // dist/mcp/server.mjs → one directory up → dist/node_modules.
    expect(probe).toMatch(/resolve\(\s*here,\s*"\.\.",\s*"node_modules",\s*rel\s*\)/);
  });

  it("keeps the publishing machine's platform out of the tarball", () => {
    expect(nextConfig.images?.unoptimized).toBe(true);

    // Same constraint as above — prepare-standalone is repo-root-bound.
    const source = readFileSync(join(root, "scripts", "prepare-standalone.mjs"), "utf8");
    expect(source).toContain('for (const pkg of ["sharp", "@img"])');
    expect(source).toContain('rm(join(dist, "node_modules", pkg)');
  });
});

describe("test collection", () => {
  it("collects component tests written as .tsx and tests for the build scripts", () => {
    const include = vitestConfig.test?.include;

    expect(include).toContain("src/**/*.test.{ts,tsx}");
    expect(include).toContain("scripts/**/*.test.ts");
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

  it("builds the publishable artifact so a broken dist can't reach publish", () => {
    const commands = workflow.jobs.dist.steps.map((step) => step.run).filter(Boolean);

    expect(commands).toContain("pnpm build:dist");
  });
});
