import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createFakeGit } from "@/test/fake-git";
import { createRepositoryPathResolver } from "@/lib/repository-path";
import {
  canonicalizePageReferences,
  codeWrappedCitationErrors,
  deriveReferences,
} from "./citation-references";
import { scratchDir } from "@/test/scratch-dir";

describe("codeWrappedCitationErrors", () => {
  const files = ["src/components/wiki/ask-store.ts", "src/lib/wiki/import-graph-cache.ts"];
  let cwd: string;
  const check = (body: string) =>
    codeWrappedCitationErrors(body, cwd, () => createRepositoryPathResolver(cwd, createFakeGit({ files })));

  beforeEach(async () => {
    cwd = await scratchDir("wrapped-citations-");
    for (const file of files) {
      await mkdir(join(cwd, dirname(file)), { recursive: true });
      await writeFile(join(cwd, file), "export const x = 1;\n", "utf8");
    }
  });
  afterEach(async () => {
    await rm(cwd, { recursive: true, force: true });
  });

  it("rejects backticked citations of real files, once per distinct tag", async () => {
    // Shape of the 2026-09 Ask Page the default writer emitted: every citation
    // backticked, so the Page derived `references: []`.
    const body = [
      "The module singleton holds the exchanges. `<Citation path=\"src/components/wiki/ask-store.ts\" symbol=\"useAskConversation\" />`",
      "",
      "It subscribes through a store. `<Citation path=\"src/components/wiki/ask-store.ts\" symbol=\"useAskConversation\" />` `<Citation path=\"src/components/wiki/ask-store.ts\" lines={[61, 112]} />`",
    ].join("\n");
    const errors = await check(body);
    expect(errors).toHaveLength(2);
    expect(errors[0]).toContain('`<Citation path="src/components/wiki/ask-store.ts" symbol="useAskConversation" />`');
    expect(errors[0]).toContain("Remove the backticks to cite src/components/wiki/ask-store.ts");
    expect(errors[1]).toContain("lines={[61, 112]}");
  });

  it("catches wrapped citations beside bare ones, which a zero-Reference check would miss", async () => {
    const body =
      'Reads with <Citation path="src/lib/wiki/import-graph-cache.ts" symbol="readImportGraphArtifact" />; ' +
      'writes with `<Citation path="src/lib/wiki/import-graph-cache.ts" symbol="writeImportGraphArtifact" />`.';
    const errors = await check(body);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("writeImportGraphArtifact");
  });

  it("canonicalizes the path before checking it exists", async () => {
    const errors = await check('See `<Citation path=".\\\\src\\\\lib\\\\wiki\\\\import-graph-cache.ts" />`.');
    expect(errors).toHaveLength(1);
  });

  it("keeps syntax examples: placeholder or invented paths, fenced blocks, and partial spans", async () => {
    const body = [
      'A citation is authored as `<Citation path="..." symbol="..." />`.',
      'Or `<Citation path="src/x.ts" symbol="foo" />` in the guide\'s table.',
      "A span that only mentions `<Citation>` is prose about the component.",
      'So is `render(<Citation path="src/components/wiki/ask-store.ts" />)` inside a larger expression.',
      "```mdx",
      '`<Citation path="src/components/wiki/ask-store.ts" />`',
      "```",
    ].join("\n");
    expect(await check(body)).toEqual([]);
  });

  it("does not build a resolver for a body with no wrapped tag", async () => {
    const getResolver = vi.fn(() => createRepositoryPathResolver(cwd, createFakeGit({ files })));
    const body = 'Bare <Citation path="src/components/wiki/ask-store.ts" /> and `inline code`.';
    expect(await codeWrappedCitationErrors(body, cwd, getResolver)).toEqual([]);
    expect(getResolver).not.toHaveBeenCalled();
  });
});

describe("canonicalizePageReferences", () => {
  let dirs: string[] = [];
  afterEach(async () => {
    await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
    dirs = [];
  });

  it("rejects unsafe Citation paths at the authoring seam", async () => {
    const cwd = await scratchDir("repository-path-");
    dirs.push(cwd);
    const resolvePath = await createRepositoryPathResolver(
      cwd,
      createFakeGit({ files: ["src/auth.ts"] }),
    );
    const result = await canonicalizePageReferences(
      [
        "---",
        "title: Auth",
        "type: flow",
        "generated_at_sha: fake123",
        "references: []",
        "---",
        "",
        'See <Citation path="../auth.ts" />.',
      ].join("\n"),
      resolvePath,
    );
    expect(result).toMatchObject({ ok: false });
  });

  it("rewrites body Citation and frontmatter Reference spellings together", async () => {
    const cwd = await scratchDir("repository-path-");
    dirs.push(cwd);
    const resolvePath = await createRepositoryPathResolver(
      cwd,
      createFakeGit({ files: ["src/Auth.ts"] }),
    );
    const source = [
      "---",
      "title: Auth",
      "type: flow",
      "generated_at_sha: fake123",
      "references:",
      "  - kind: file",
      "    path: SRC\\\\auth.ts",
      "---",
      "",
      'See <Citation path=".\\\\src\\\\auth.ts" />.',
      "",
    ].join("\n");
    const result = await canonicalizePageReferences(source, resolvePath);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.source).toContain("path: src/Auth.ts");
    expect(result.source).toContain('<Citation path="src/Auth.ts" />');
  });

  it("masks a fence after a blank line without stalling the scan", async () => {
    const cwd = await scratchDir("repository-path-");
    dirs.push(cwd);
    const resolvePath = await createRepositoryPathResolver(
      cwd,
      createFakeGit({ files: ["src/Auth.ts"] }),
    );
    // The blank line before the fence is the regression: the fence probe used
    // to match across it, mask nothing, and pin the scan on the blank line
    // forever (vitest's timeout is what fails here without the fix).
    const source = [
      "---",
      "title: Auth",
      "type: flow",
      "generated_at_sha: fake123",
      "references: []",
      "---",
      "",
      'See <Citation path=".\\\\src\\\\auth.ts" />.',
      "",
      "```md",
      '  <Citation path="SRC/auth.ts" />',
      "```",
      "",
      "  ```md",
      '<Citation path="src\\\\AUTH.ts" />',
      "  ```",
      "",
    ].join("\n");
    const result = await canonicalizePageReferences(source, resolvePath);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // Only the prose Citation is rewritten; both fenced ones (flush and
    // indented fences) stay masked and untouched.
    expect(result.source).toContain('<Citation path="src/Auth.ts" />');
    expect(result.source).toContain('<Citation path="SRC/auth.ts" />');
    expect(result.source).toContain('<Citation path="src\\\\AUTH.ts" />');
  });
});

describe("deriveReferences", () => {
  it("derives symbol, lines, and file kinds from Citation tags", () => {
    const body = [
      'Start at <Citation path="src/auth.ts" symbol="login" />, config at',
      '<Citation path="src/config.ts" lines={[3, 9]} />, docs in',
      '<Citation path="README.md" />.',
    ].join("\n");
    const { references, errors } = deriveReferences(body);
    expect(errors).toEqual([]);
    expect(references).toEqual([
      { kind: "symbol", path: "src/auth.ts", symbol: "login" },
      { kind: "lines", path: "src/config.ts", lines: [3, 9] },
      { kind: "file", path: "README.md" },
    ]);
  });

  it("dedupes identical citation units", () => {
    const body =
      '<Citation path="src/auth.ts" symbol="login" /> and again ' +
      '<Citation path="src/auth.ts" symbol="login" />';
    const { references } = deriveReferences(body);
    expect(references).toHaveLength(1);
  });

  it("ignores citations inside code fences and inline code", () => {
    const body = [
      "```tsx",
      '<Citation path="example/fake.ts" symbol="nope" />',
      "```",
      'Inline `<Citation path="also/fake.ts" />` too.',
      '<Citation path="src/auth.ts" symbol="login" />',
    ].join("\n");
    const { references, errors } = deriveReferences(body);
    expect(errors).toEqual([]);
    expect(references).toEqual([
      { kind: "symbol", path: "src/auth.ts", symbol: "login" },
    ]);
  });

  it("rejects a missing or expression-valued path", () => {
    expect(deriveReferences("<Citation symbol=\"x\" />").errors[0]).toContain(
      'missing required "path"',
    );
    expect(deriveReferences("<Citation path={p} />").errors[0]).toContain(
      "string literal",
    );
  });

  it("rejects symbol+lines together and malformed lines", () => {
    const both = deriveReferences(
      '<Citation path="a.ts" symbol="x" lines={[1, 2]} />',
    );
    expect(both.errors[0]).toContain("not both");
    const bad = deriveReferences('<Citation path="a.ts" lines="1-2" />');
    expect(bad.errors[0]).toContain("two-number array");
  });
});
