import { describe, expect, it } from "vitest";
import { splitPage } from "@/lib/wiki/page/frontmatter";
import { applyCodeOwnedFrontmatter } from "./generated-frontmatter";

const stamps = { generatedAtSha: "abc1234", generatedAt: "2026-09-23T00:00:00.000Z", agentId: "codex", agentVersion: "codex-cli 0.156.0" };

const page = (frontmatter: string, body: string) => `---\n${frontmatter}---\n\n${body}\n`;

function apply(source: string, extra: Partial<Parameters<typeof applyCodeOwnedFrontmatter>[1]> = {}) {
  const result = applyCodeOwnedFrontmatter(source, { ...stamps, ...extra });
  if (!result.ok) throw new Error(result.errors.join("; "));
  const split = splitPage(result.source);
  if (!split) throw new Error("stamped page does not satisfy the schema");
  return split;
}

describe("applyCodeOwnedFrontmatter", () => {
  it("stamps provenance the Agent no longer writes, so the schema gate passes", () => {
    const { frontmatter } = apply(page("title: Auth\ntype: module\n", "Prose."));
    expect(frontmatter.generated_at_sha).toBe("abc1234");
    expect(frontmatter.generated_at).toBe("2026-09-23T00:00:00.000Z");
    expect(frontmatter.generated_by).toEqual({ agent_id: "codex", version: "codex-cli 0.156.0" });
  });

  it("derives references from body citations and discards whatever the Agent listed", () => {
    const { frontmatter, body } = apply(page(
      "title: Auth\ntype: module\ngenerated_at_sha: forged\nreferences:\n  - kind: file\n    path: src/invented.ts\n",
      [
        'Login <Citation path="src/auth/login.ts" symbol="login" /> and again <Citation path="src/auth/login.ts" symbol="login" />.',
        'Config <Citation path="config.yaml" lines={[3, 9]} />, module <Citation path="src/auth/index.ts" />.',
        "```mdx\n<Citation path=\"src/example-only.ts\" />\n```",
      ].join("\n\n"),
    ));
    expect(frontmatter.generated_at_sha).toBe("abc1234");
    expect(frontmatter.references).toEqual([
      { kind: "symbol", path: "src/auth/login.ts", symbol: "login" },
      { kind: "lines", path: "config.yaml", lines: [3, 9] },
      { kind: "file", path: "src/auth/index.ts" },
    ]);
    expect(body).toContain("src/example-only.ts");
  });

  it("keeps an existing Page's References through a reformat, without stale hashes", () => {
    const { frontmatter } = apply(
      page("title: Auth\ntype: module\n", 'Body <Citation path="src/a.ts" symbol="a" />.'),
      { preserveReferences: [
        { kind: "symbol", path: "src/a.ts", symbol: "a", body_hash: "old" },
        { kind: "file", path: "src/legacy.ts", body_hash: "old" },
      ] },
    );
    expect(frontmatter.references).toEqual([
      { kind: "symbol", path: "src/a.ts", symbol: "a" },
      { kind: "file", path: "src/legacy.ts" },
    ]);
  });

  it("returns citation parse errors for the validation retry", () => {
    const result = applyCodeOwnedFrontmatter(
      page("title: Auth\ntype: module\n", '<Citation path="src/a.ts" symbol="a" lines={[1, 2]} />'),
      stamps,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors[0]).toContain("either a symbol or a line range");
  });

  it("passes unparseable output through for the renderability gate to report", () => {
    const broken = "no frontmatter here";
    expect(applyCodeOwnedFrontmatter(broken, stamps)).toEqual({ ok: true, source: broken });
  });
});
