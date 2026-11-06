import { describe, expect, it, beforeEach } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { compilePageCached, _clearCompileCache } from "./compile-cache";

function page(body: string): string {
  return `---\ntitle: Test\ntype: module\ngenerated_at_sha: abc123\n---\n\n${body}`;
}

describe("compilePageCached", () => {
  beforeEach(() => _clearCompileCache());

  it("compiles the same content and frontmatter as the uncached path", async () => {
    const { content, frontmatter } = await compilePageCached(
      page('Hello.\n\n<Citation path="src/a.ts" symbol="foo" />\n'),
    );
    const html = renderToStaticMarkup(content);
    expect(html).toContain("Hello.");
    expect(html).toContain("foo");
    expect(frontmatter.title).toBe("Test");
  });

  it("returns the identical memoized result for the same source (cache hit)", async () => {
    const source = page("Same body.");
    const first = await compilePageCached(source);
    const second = await compilePageCached(source);
    // Same object reference => the second call did not recompile.
    expect(second).toBe(first);
  });

  it("recompiles when the source changes (hash-keyed, not time-keyed)", async () => {
    const a = await compilePageCached(page("Body A."));
    const b = await compilePageCached(page("Body B."));
    expect(b).not.toBe(a);
    expect(renderToStaticMarkup(b.content)).toContain("Body B.");
  });

  it("does not cache a failed compile — the throw still propagates and a later fix recompiles", async () => {
    const bad = page("<Note>{eval('1+1')}</Note>\n");
    await expect(compilePageCached(bad)).rejects.toThrow(/eval/i);
    // Same bad source retried: still throws (nothing poisoned), still not cached.
    await expect(compilePageCached(bad)).rejects.toThrow(/eval/i);
    // A corrected body compiles cleanly.
    const good = await compilePageCached(page("Fixed."));
    expect(renderToStaticMarkup(good.content)).toContain("Fixed.");
  });
});
