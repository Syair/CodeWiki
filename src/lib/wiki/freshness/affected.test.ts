import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdir, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createFakeGit } from "@/test/fake-git";
import { fixedPlacement } from "@/lib/wiki/placement/evidence-placement";
import type { Placement } from "@/lib/wiki/placement/placement-summary";
import { captureReferenceHashes } from "@/lib/drift/capture";
import { checkDriftForPaths } from "./affected";
import { sweepDrift } from "./sweep";
import { routingMapPath } from "@/lib/wiki/store/layout";
import { scratchDir } from "@/test/scratch-dir";

const TS_FILE = `export function login(user: string): boolean {
  return user.length > 0;
}

export function logout(): void {}
`;

async function writeCapturedPage(
  cwd: string,
  wikiDir: string,
  slug: string,
  opts: { title: string; path: string; symbol: string },
) {
  const source = [
    "---",
    `id: ${slug.toUpperCase().replace(/-/g, "")}`,
    `title: ${opts.title}`,
    "type: flow",
    "generated_at_sha: abc1234",
    "references:",
    "  - kind: symbol",
    `    path: ${opts.path}`,
    `    symbol: ${opts.symbol}`,
    "---",
    "",
    `# ${opts.title}`,
    "",
  ].join("\n");
  const captured = await captureReferenceHashes(source, cwd);
  await writeFile(join(wikiDir, `${slug}.mdx`), captured, "utf8");
}

describe("checkDriftForPaths", () => {
  let cwd: string;
  let wikiDir: string;

  beforeEach(async () => {
    cwd = await scratchDir("affected-");
    wikiDir = join(cwd, ".codewiki");
    await mkdir(join(cwd, "src"), { recursive: true });
    await mkdir(wikiDir, { recursive: true });
    await writeFile(join(cwd, "src", "auth.ts"), TS_FILE, "utf8");
    await writeFile(join(cwd, "src", "other.ts"), "export const x = 1;\n", "utf8");
  });
  afterEach(async () => {
    await rm(cwd, { recursive: true, force: true });
  });

  it("returns only pages citing the given paths, with drift verdicts", async () => {
    await writeCapturedPage(cwd, wikiDir, "login-handling", {
      title: "Login handling",
      path: "src/auth.ts",
      symbol: "login",
    });
    await writeCapturedPage(cwd, wikiDir, "other-things", {
      title: "Other things",
      path: "src/other.ts",
      symbol: "x",
    });

    // Change the cited symbol's content after capture — the page goes stale.
    await writeFile(
      join(cwd, "src", "auth.ts"),
      TS_FILE.replace("user.length > 0", "user.length > 1"),
      "utf8",
    );

    const git = createFakeGit({ changedFiles: ["src/auth.ts"] });
    const result = await checkDriftForPaths({ cwd, wikiDir }, ["src/auth.ts"], { git });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.pages).toHaveLength(1);
    const page = result.pages[0];
    expect(page.slug).toBe("login-handling");
    expect(page.id).toBe("LOGINHANDLING");
    expect(page.state).toBe("stale");
    expect(page.refs[0].status).toBe("stale");
    expect(page.refs[0].reason).toBeTruthy();
  });

  it("reports broken when the cited symbol is gone", async () => {
    await writeCapturedPage(cwd, wikiDir, "logout-handling", {
      title: "Logout handling",
      path: "src/auth.ts",
      symbol: "logout",
    });
    await writeFile(
      join(cwd, "src", "auth.ts"),
      TS_FILE.replace("export function logout(): void {}\n", ""),
      "utf8",
    );

    const git = createFakeGit({ changedFiles: ["src/auth.ts"] });
    const result = await checkDriftForPaths({ cwd, wikiDir }, ["src/auth.ts"], { git });
    expect(result.ok && result.pages[0].state).toBe("broken");
  });

  it("shares the file cache, resolver, and Git listings across repeated refs", async () => {
    const rawPage = (slug: string, title: string) =>
      [
        "---",
        `id: ${slug.toUpperCase().replace(/-/g, "")}`,
        `title: ${title}`,
        "type: flow",
        "generated_at_sha: abc1234",
        "references:",
        "  - kind: symbol",
        "    path: src/auth.ts",
        "    symbol: login",
        "---",
        "",
        `# ${title}`,
        "",
      ].join("\n");
    await writeFile(join(wikiDir, "first.mdx"), rawPage("first", "First"), "utf8");
    await writeFile(join(wikiDir, "second.mdx"), rawPage("second", "Second"), "utf8");

    const baseGit = createFakeGit({
      changedFiles: ["src/auth.ts"],
      files: ["src/auth.ts"],
    });
    const calls = { changed: 0, listed: 0, resolved: 0 };
    const git = {
      ...baseGit,
      async changedFilesSince(cwd: string, sha: string) {
        calls.changed++;
        return baseGit.changedFilesSince(cwd, sha);
      },
      async listFiles(cwd: string, opts?: { untracked?: boolean }) {
        calls.listed++;
        return baseGit.listFiles(cwd, opts);
      },
    };
    // The FileCache and resolver lifetimes belong to the sweep now (COD-170);
    // only the resolver stays reachable, as a counting seam.
    const result = await sweepDrift({
      target: { cwd, wikiDir },
      selection: { kind: "citing", paths: ["src/auth.ts"] },
      git,
      // Hashless References must reach the baseline diff: a full clone's
      // placement, where every stored value is on the trunk line.
      placement: fixedPlacement(),
      _resolver: async () => {
        calls.resolved++;
        return { startLine: 1, endLine: 1, text: "export function login() {}", signature: "login" };
      },
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.pages.map((page) => page.slug)).toEqual(["first", "second"]);
    expect(result.pages.every((page) => page.state === "stale")).toBe(true);
    expect(calls.changed).toBe(1);
    // Two calls belong to path canonicalisation and two to the shared drift
    // tracked/visible listing; per-page work adds no more subprocess scans.
    expect(calls.listed).toBe(4);
    expect(calls.resolved).toBe(2);
  });

  it("defaults to the git-dirty files", async () => {
    await writeCapturedPage(cwd, wikiDir, "login-handling", {
      title: "Login handling",
      path: "src/auth.ts",
      symbol: "login",
    });
    const git = createFakeGit({
      dirtyFiles: ["src/auth.ts"],
      changedFiles: ["src/auth.ts"],
    });
    const result = await checkDriftForPaths({ cwd, wikiDir }, undefined, { git });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.paths).toEqual(["src/auth.ts"]);
    expect(result.pages.map((p) => p.slug)).toEqual(["login-handling"]);
    // Unchanged content since capture: fresh, nothing to repair.
    expect(result.pages[0].state).toBe("fresh");
  });

  it("returns empty for a clean tree and for uncited files", async () => {
    await writeCapturedPage(cwd, wikiDir, "login-handling", {
      title: "Login handling",
      path: "src/auth.ts",
      symbol: "login",
    });

    const clean = await checkDriftForPaths({ cwd, wikiDir }, undefined, {
      git: createFakeGit({ dirtyFiles: [] }),
    });
    expect(clean).toEqual({ ok: true, paths: [], pages: [], checkoutBehind: 0 });

    const uncited = await checkDriftForPaths({ cwd, wikiDir }, ["src/other.ts"], {
      git: createFakeGit({}),
    });
    expect(uncited.ok && uncited.pages).toEqual([]);
  });

  it("narrows through the reverse index, keeps only requested refs, and sorts pages", async () => {
    const source = [
      "---",
      "id: ZED",
      "title: Zed",
      "type: flow",
      "generated_at_sha: abc1234",
      "references:",
      "  - kind: file",
      "    path: src/auth.ts",
      "  - kind: file",
      "    path: src/missing.ts",
      "---",
      "",
      "# Zed",
      "",
    ].join("\n");
    const captured = await captureReferenceHashes(source, cwd);
    await writeFile(join(wikiDir, "zed.mdx"), captured, "utf8");
    await writeCapturedPage(cwd, wikiDir, "alpha", {
      title: "Alpha",
      path: "src/auth.ts",
      symbol: "login",
    });
    await writeFile(join(wikiDir, "unrelated.mdx"), "not frontmatter\n", "utf8");

    const result = await checkDriftForPaths({ cwd, wikiDir }, ["src/auth.ts"], {
      git: createFakeGit({ changedFiles: ["src/auth.ts"] }),
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.pages.map((page) => page.slug)).toEqual(["alpha", "zed"]);
    expect(result.pages[1]?.refs).toHaveLength(1);
    expect(result.pages[1]?.refs[0]?.ref.path).toBe("src/auth.ts");
    // The unrelated missing reference is excluded before roll-up, so it cannot
    // turn this targeted check into a broken page.
    expect(result.pages[1]?.state).not.toBe("broken");
    await expect(stat(routingMapPath(wikiDir))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("counts a Page it cannot compare at all instead of listing it (ADR-0059)", async () => {
    const page = (slug: string, anchor: string, locatedAt?: string) =>
      [
        "---",
        `id: ${slug.toUpperCase().replace(/-/g, "")}`,
        `title: ${slug}`,
        "type: flow",
        `generated_at_sha: ${anchor}`,
        "references:",
        "  - kind: symbol",
        "    path: src/auth.ts",
        "    symbol: login",
        ...(locatedAt ? [`    located_at: ${locatedAt}`] : []),
        "  - kind: symbol",
        "    path: src/auth.ts",
        "    symbol: logout",
        "---",
        "",
        `# ${slug}`,
        "",
      ].join("\n");
    const write = async (slug: string, anchor: string, locatedAt?: string) =>
      writeFile(
        join(wikiDir, `${slug}.mdx`),
        await captureReferenceHashes(page(slug, anchor, locatedAt), cwd),
        "utf8",
      );
    await write("behind", "c0ffee1");
    await write("partly-behind", "abc1234", "c0ffee1");
    await write("compared", "abc1234");
    // Compared, logout would read Broken on every Page.
    await writeFile(
      join(cwd, "src", "auth.ts"),
      TS_FILE.replace("export function logout(): void {}\n", ""),
      "utf8",
    );
    const placement = fixedPlacement(
      (value): Placement =>
        value === "c0ffee1"
          ? { class: "newer", full: `c0ffee1${"0".repeat(33)}`, line: "tracking" }
          : { class: "line", full: value, line: "local" },
    );

    const result = await checkDriftForPaths({ cwd, wikiDir }, ["src/auth.ts"], {
      git: createFakeGit({ changedFiles: ["src/auth.ts"] }),
      placement,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.checkoutBehind).toBe(1);
    expect(result.pages.map((p) => [p.slug, p.state])).toEqual([
      ["compared", "broken"],
      // Only one Reference is behind: the Page stays listed, and the Broken
      // one it could compare still decides its state.
      ["partly-behind", "broken"],
    ]);
    const partly = result.pages.find((p) => p.slug === "partly-behind")!;
    expect(partly.refs[0].notCompared).toEqual({
      cause: "checkout-behind",
      value: "location",
      commit: "c0ffee1",
    });
    expect(partly.refs[1].status).toBe("broken");
  });

  it("fails with no-git when dirty files can't be determined and no paths given", async () => {
    const result = await checkDriftForPaths({ cwd, wikiDir }, undefined, {
      git: createFakeGit({}),
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("no-git");
  });
});
