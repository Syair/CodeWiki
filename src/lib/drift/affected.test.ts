import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFakeGit } from "@/lib/git";
import { captureReferenceHashes } from "./capture";
import { checkDriftForPaths } from "./affected";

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
    cwd = await mkdtemp(join(tmpdir(), "affected-"));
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
    const result = await checkDriftForPaths(cwd, wikiDir, ["src/auth.ts"], { git });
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
    const result = await checkDriftForPaths(cwd, wikiDir, ["src/auth.ts"], { git });
    expect(result.ok && result.pages[0].state).toBe("broken");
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
    const result = await checkDriftForPaths(cwd, wikiDir, undefined, { git });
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

    const clean = await checkDriftForPaths(cwd, wikiDir, undefined, {
      git: createFakeGit({ dirtyFiles: [] }),
    });
    expect(clean).toEqual({ ok: true, paths: [], pages: [] });

    const uncited = await checkDriftForPaths(cwd, wikiDir, ["src/other.ts"], {
      git: createFakeGit({}),
    });
    expect(uncited.ok && uncited.pages).toEqual([]);
  });

  it("fails with no-git when dirty files can't be determined and no paths given", async () => {
    const result = await checkDriftForPaths(cwd, wikiDir, undefined, {
      git: createFakeGit({}),
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("no-git");
  });
});
