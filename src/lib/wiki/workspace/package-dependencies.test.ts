import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, win32 } from "node:path";
import type { ResolvedMember } from "@/lib/projects/workspaces";
import { manifestLabel, readNpmManifests } from "./npm-manifests";
import { readPackageDependencies } from "./package-dependencies";

let root: string;

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "codewiki-packages-"));
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

/** A checkout under the scratch root holding `files`, JSON-encoded unless already a string. */
async function checkout(name: string, files: Record<string, unknown>): Promise<string> {
  const dir = join(root, name);
  for (const [path, content] of Object.entries(files)) {
    const file = join(dir, path);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, typeof content === "string" ? content : JSON.stringify(content, null, 2));
  }
  await mkdir(dir, { recursive: true });
  return dir;
}

function member(path: string, name: string): ResolvedMember {
  return { identity: path, project: { path, canonicalPath: path, name, addedAt: "2026-11-29T00:00:00.000Z" } };
}

describe("readPackageDependencies", () => {
  it("finds a direct dependency with its manifest, package name and range", async () => {
    const web = await checkout("direct-web", {
      "package.json": { name: "web", dependencies: { "@acme/sdk": "^2.1.0", react: "19.0.0" } },
    });
    const sdk = await checkout("direct-sdk", { "package.json": { name: "@acme/sdk" } });

    const read = await readPackageDependencies([member(web, "Web"), member(sdk, "SDK")]);

    expect(read.dependencies).toEqual([
      {
        from: web,
        to: sdk,
        evidence: [{ manifest: "package.json", packageName: "@acme/sdk", range: "^2.1.0", field: "dependencies" }],
      },
    ]);
    expect(read.members.map((m) => [m.name, m.publishes, m.gap])).toEqual([
      ["Web", ["web"], null],
      ["SDK", ["@acme/sdk"], null],
    ]);
  });

  it("reads every package a member publishes, from pnpm's list and the workspaces field", async () => {
    const platform = await checkout("several-platform", {
      "package.json": { name: "platform-root", private: true },
      "pnpm-workspace.yaml": "packages:\n  - 'packages/*'\n  - '!packages/scratch'\n",
      "packages/ui/package.json": { name: "@acme/ui" },
      "packages/api-client/package.json": { name: "@acme/api-client" },
      "packages/scratch/package.json": { name: "@acme/scratch" },
    });
    const yarnish = await checkout("several-yarn", {
      "package.json": { name: "tools", workspaces: { packages: ["libs/**"] } },
      "libs/deep/log/package.json": { name: "@acme/log" },
    });
    const app = await checkout("several-app", {
      "package.json": {
        name: "app",
        dependencies: { "@acme/ui": "workspace:*", "@acme/scratch": "1.0.0" },
        devDependencies: { "@acme/log": "^1.0.0" },
        peerDependencies: { "@acme/api-client": ">=3" },
      },
    });

    const read = await readPackageDependencies([
      member(platform, "Platform"),
      member(yarnish, "Tools"),
      member(app, "App"),
    ]);

    expect(read.members[0]!.publishes).toEqual(["platform-root", "@acme/api-client", "@acme/ui"]);
    expect(read.members[1]!.publishes).toEqual(["tools", "@acme/log"]);
    expect(read.dependencies).toEqual([
      {
        from: app,
        to: platform,
        evidence: [
          { manifest: "package.json", packageName: "@acme/ui", range: "workspace:*", field: "dependencies" },
          { manifest: "package.json", packageName: "@acme/api-client", range: ">=3", field: "peerDependencies" },
        ],
      },
      {
        from: app,
        to: yarnish,
        evidence: [{ manifest: "package.json", packageName: "@acme/log", range: "^1.0.0", field: "devDependencies" }],
      },
    ]);
  });

  it("finds nothing when a member depends on nothing another member publishes", async () => {
    const one = await checkout("nothing-one", {
      "package.json": { name: "one", dependencies: { lodash: "^4.0.0" } },
      "pnpm-workspace.yaml": "packages: ['pkgs/*']\n",
      // A dependency on a package of its own is a link inside the member.
      "pkgs/inner/package.json": { name: "one-inner", dependencies: { one: "workspace:*" } },
    });
    const two = await checkout("nothing-two", { "package.json": { name: "two" } });

    const read = await readPackageDependencies([member(one, "One"), member(two, "Two")]);

    expect(read.dependencies).toEqual([]);
    expect(read.members.every((m) => m.gap === null)).toBe(true);
  });

  it("names an unreadable manifest as a gap and still reads the other members", async () => {
    const broken = await checkout("gap-broken", { "package.json": "{ not json" });
    const python = await checkout("gap-python", { "pyproject.toml": "[project]\nname = 'svc'\n" });
    const gone = join(root, "gap-gone");
    const web = await checkout("gap-web", { "package.json": { name: "gap-web", dependencies: { lib: "1" } } });
    const lib = await checkout("gap-lib", { "package.json": { name: "lib" } });
    const unregistered: ResolvedMember = { identity: join(root, "gap-unregistered"), project: null };

    const read = await readPackageDependencies([
      member(broken, "Broken"),
      member(python, "Service"),
      member(gone, "Gone"),
      unregistered,
      member(web, "Web"),
      member(lib, "Lib"),
    ]);

    expect(read.members.map((m) => m.gap?.kind ?? null)).toEqual([
      "unreadable-manifest",
      "no-manifest",
      "source-missing",
      "not-registered",
      null,
      null,
    ]);
    expect(read.members[0]!.gap!.message).toContain("package.json");
    expect(read.dependencies).toEqual([{ from: web, to: lib, evidence: [expect.objectContaining({ packageName: "lib" })] }]);
  });

  it("labels a nested manifest with forward slashes on every platform", async () => {
    const mono = await checkout("paths-mono", {
      "package.json": { name: "mono-root", workspaces: ["apps\\*"] },
      "apps/site/package.json": { name: "site", dependencies: { core: "^1" } },
    });
    const core = await checkout("paths-core", { "package.json": { name: "core" } });

    const read = await readPackageDependencies([member(mono, "Mono"), member(core, "Core")]);

    expect(read.dependencies[0]!.evidence[0]!.manifest).toBe("apps/site/package.json");
    expect(manifestLabel("C:\\work\\mono", "C:\\work\\mono\\apps\\site\\package.json", win32)).toBe(
      "apps/site/package.json",
    );
  });
});

describe("readNpmManifests", () => {
  it("never walks into node_modules", async () => {
    const dir = await checkout("skip-modules", {
      "package.json": { name: "skip", workspaces: ["**"] },
      "node_modules/leftpad/package.json": { name: "leftpad" },
      "lib/package.json": { name: "skip-lib" },
    });

    const read = await readNpmManifests(dir);

    expect(read.ok && read.manifests.publishes).toEqual(["skip", "skip-lib"]);
  });
});
