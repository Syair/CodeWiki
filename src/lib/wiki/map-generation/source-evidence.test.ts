import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createFakeGit } from "@/test/fake-git";
import { scratchDir } from "@/test/scratch-dir";
import { collectMapSourceEvidence } from "./source-evidence";

describe("collectMapSourceEvidence", () => {
  let root: string;

  async function seed(files: Record<string, string>) {
    for (const [path, text] of Object.entries(files)) {
      const file = join(root, ...path.split("/"));
      await mkdir(join(file, ".."), { recursive: true });
      await writeFile(file, text, "utf8");
    }
    return createFakeGit({ headSha: "abc1234", files: Object.keys(files) });
  }

  const collect = async (files: Record<string, string>) => {
    const result = await collectMapSourceEvidence({ cwd: root, git: await seed(files) });
    if (!result.ok) throw new Error(result.message);
    return result.evidence;
  };

  beforeEach(async () => {
    root = await scratchDir("codewiki-map-evidence-");
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("collects the README, the commands, the screens, the entry points and the source tree", async () => {
    const evidence = await collect({
      "README.md": "# Small app\n\nSign in, then search.\n",
      "package.json": JSON.stringify({
        name: "small-app",
        description: "A small app.",
        bin: { small: "bin/small.mjs" },
        scripts: { dev: "next dev", build: "next build" },
      }),
      "bin/small.mjs": "#!/usr/bin/env node\n",
      "src/index.ts": "export {};\n",
      "src/app/search/page.tsx": "export default function Page() { return null; }\n",
      "src/app/api/search/route.ts": "export function GET() {}\n",
      "src/lib/auth/session.ts": "export const a = 1;\n",
      "src/lib/auth/deep/nested/token.ts": "export const b = 2;\n",
    });

    expect(evidence.text).toContain("## README (README.md)");
    expect(evidence.text).toContain("Sign in, then search.");
    expect(evidence.text).toContain("bin small: bin/small.mjs");
    expect(evidence.text).toContain("script dev: next dev");
    expect(evidence.text).toContain("src/app/search/page.tsx");
    expect(evidence.text).toContain("src/app/api/search/route.ts");
    expect(evidence.text).toContain("## Entry points\n\nsrc/index.ts");
    // Deeper directories fold into their ancestor at the listed depth.
    expect(evidence.text).toContain("src/lib/auth/ (2 source files)");
    expect(evidence.checked).toEqual([
      "README.md",
      "The name, bin entries and scripts of package.json",
      "The paths of 3 screen, endpoint and command files",
      "The paths of 1 entry-point files",
      "The directory layout of 6 source files, to depth 3",
    ]);
    expect(evidence.limits).toEqual([]);
    expect(evidence.fileCount).toBe(8);
  });

  it("leaves tests, fixtures and build output out of the evidence", async () => {
    const evidence = await collect({
      "src/search.ts": "export const a = 1;\n",
      "src/search.test.ts": "export const b = 1;\n",
      "e2e/reader.spec.ts": "export const c = 1;\n",
      "dist/app/page.js": "export const d = 1;\n",
    });

    expect(evidence.text).toContain("src/ (1 source file)");
    expect(evidence.text).not.toContain("search.test.ts");
    expect(evidence.text).not.toContain("dist");
    expect(evidence.fileCount).toBe(1);
  });

  it("says what it did not find, so the proposal records the limit", async () => {
    const evidence = await collect({ "docs/notes.txt": "nothing to run\n" });

    expect(evidence.limits).toEqual([
      "The repository has no README at its root.",
      "The repository has no package.json at its root, so no commands were read from one.",
      "No file matched a screen, endpoint or command convention.",
      "No source file was found among the tracked files.",
    ]);
    expect(evidence.checked).toEqual([]);
  });

  it("cuts a section at its budget, on a line end, and says it was cut", async () => {
    const line = "A line of the README that is here to fill the budget up.\n";
    const evidence = await collect({ "README.md": line.repeat(400), "src/a.ts": "export {};\n" });

    expect(evidence.limits).toContain("README.md was read only to its first 6000 characters.");
    expect(evidence.checked).toContain("The first 6000 characters of README.md");
    const readme = evidence.text.split("## Source tree")[0];
    expect(readme.length).toBeLessThan(6_200);
    expect(readme.trimEnd().endsWith("fill the budget up.")).toBe(true);
  });

  it("reports a package.json that does not parse as a limit, and goes on", async () => {
    const evidence = await collect({ "package.json": "{ not json", "src/a.ts": "export {};\n" });
    expect(evidence.limits).toContain("package.json does not parse, so its commands were not read.");
    expect(evidence.text).toContain("## Source tree");
  });

  it("is refused when git cannot list the files: an unlisted repository is not an empty one", async () => {
    const result = await collectMapSourceEvidence({ cwd: root, git: createFakeGit({ headSha: "abc1234" }) });
    expect(result).toMatchObject({ ok: false });
  });
});
