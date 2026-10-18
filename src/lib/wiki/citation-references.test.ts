import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createFakeGit } from "@/test/fake-git";
import { createRepositoryPathResolver } from "@/lib/repository-path";
import { codeWrappedCitationErrors } from "./citation-references";

describe("codeWrappedCitationErrors", () => {
  const files = ["src/components/wiki/ask-store.ts", "src/lib/wiki/import-graph-cache.ts"];
  let cwd: string;
  const check = (body: string) =>
    codeWrappedCitationErrors(body, cwd, () => createRepositoryPathResolver(cwd, createFakeGit({ files })));

  beforeEach(async () => {
    cwd = await mkdtemp(join(tmpdir(), "wrapped-citations-"));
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
