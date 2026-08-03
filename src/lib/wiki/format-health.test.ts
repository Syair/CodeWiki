import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  checkAllPagesFormat,
  checkPageFormat,
  salvageIdentity,
} from "./format-health";

const validPage = `---
title: Retry logic
type: module
generated_at_sha: "abc123"
---

Body prose.
`;

// Corrupt the YAML mid-frontmatter — the classic external-edit casualty. The
// strict parser rejects it, but the line-based scalar parse still sees the
// id/title lines above the damage.
const corruptFrontmatter = `---
id: 01JSALVAGED
title: Broken page
type: module
provenance: selection
generated_at_sha: "abc123"
references: [unclosed
---

Body prose.
`;

describe("checkPageFormat", () => {
  it("passes a valid page", async () => {
    expect(await checkPageFormat(validPage)).toEqual({ ok: true });
  });

  it("flags a component outside the locked vocabulary", async () => {
    const check = await checkPageFormat(`${validPage}\n<Bogus />\n`);
    expect(check.ok).toBe(false);
    if (!check.ok) {
      expect(check.errors.join("\n")).toContain('Disallowed component "<Bogus>"');
    }
  });

  it("flags frontmatter that fails the schema", async () => {
    const noTitle = `---\ntype: module\ngenerated_at_sha: "abc123"\n---\n\nBody.\n`;
    const check = await checkPageFormat(noTitle);
    expect(check.ok).toBe(false);
    if (!check.ok) {
      expect(check.errors.join("\n")).toContain("Invalid page frontmatter");
    }
  });

  it("flags MDX that no longer compiles", async () => {
    const check = await checkPageFormat(`${validPage}\n<Note type="info">unclosed\n`);
    expect(check.ok).toBe(false);
    if (!check.ok) expect(check.errors.length).toBeGreaterThan(0);
  });

  it("flags Mermaid grammar that MDX compilation alone cannot see", async () => {
    const check = await checkPageFormat(`${validPage}
<Mermaid title="Broken sequence" chart={\`sequenceDiagram
  participant Store
  participant Disk
  Store->>Disk: delete provider; remove file if empty\`} />
`);
    expect(check.ok).toBe(false);
    if (!check.ok) {
      expect(check.errors.join("\n")).toContain('Mermaid "Broken sequence"');
      expect(check.errors.join("\n")).toMatch(/Parse error on line 4/i);
    }
  });

  it("flags prose parsed as a bare MDX JavaScript expression", async () => {
    const check = await checkPageFormat(
      `${validPage}\n> "{n} files are claimed by no Area"\n`,
    );
    expect(check.ok).toBe(false);
    if (!check.ok) {
      expect(check.errors.join("\n")).toContain(
        "Bare JavaScript expressions are not allowed in page content",
      );
    }
  });

  it("allows CodeEmbed source as an expression child", async () => {
    const source = `${validPage}
<CodeEmbed path="src/example.ts">{\`const value = { ok: true };\`}</CodeEmbed>
`;
    expect(await checkPageFormat(source)).toEqual({ ok: true });
  });

  it("allows PascalCase TSX and generic types in multiline CodeEmbed source", async () => {
    const source = `${validPage}
<CodeEmbed path="src/example.tsx">{\`function Example() {
  return <ButtonPrimitive />;
}

const tabs = children.filter(
  (child): child is ReactElement<TabProps> => true,
);\`}</CodeEmbed>
`;
    expect(await checkPageFormat(source)).toEqual({ ok: true });
  });
});

describe("checkAllPagesFormat", () => {
  let wikiDir: string;
  beforeEach(async () => {
    wikiDir = await mkdtemp(join(tmpdir(), "format-health-"));
    await mkdir(wikiDir, { recursive: true });
  });
  afterEach(async () => {
    await rm(wikiDir, { recursive: true, force: true });
  });

  it("returns only the pages that fail, with a salvaged title", async () => {
    await writeFile(join(wikiDir, "good.mdx"), validPage, "utf8");
    await writeFile(join(wikiDir, "bad.mdx"), corruptFrontmatter, "utf8");

    const malformed = await checkAllPagesFormat(wikiDir);
    expect(malformed).toHaveLength(1);
    expect(malformed[0].slug).toBe("bad");
    expect(malformed[0].title).toBe("Broken page");
    expect(malformed[0].errors.length).toBeGreaterThan(0);
  });

  it("returns empty for a healthy wiki", async () => {
    await writeFile(join(wikiDir, "good.mdx"), validPage, "utf8");
    expect(await checkAllPagesFormat(wikiDir)).toEqual([]);
  });
});

describe("the repo's own committed corpus", () => {
  // CodeWiki's `.codewiki/` is 126 real, agent-authored, committed pages —
  // by far the most realistic input the shared MDX/frontmatter gate will ever
  // see, and until now no test ran the gate against any of it. Every component
  // vocabulary change, frontmatter schema change and compile-pipeline change
  // has to keep these readable, so this turns them into a regression net.
  //
  // If this fails, do not weaken it: either the change broke the format
  // contract, or a page really is malformed and the reader would show it in
  // the drift dashboard's "malformed" section.
  it("passes the format gate every page must pass", async () => {
    const wikiDir = resolve(__dirname, "..", "..", "..", ".codewiki");
    const malformed = await checkAllPagesFormat(wikiDir);
    expect(malformed.map((m) => `${m.slug}: ${m.errors.join("; ")}`)).toEqual([]);
  }, 60_000);
});

describe("salvageIdentity", () => {
  it("recovers id/parent/provenance lines from corrupt YAML", () => {
    const salvaged = salvageIdentity(corruptFrontmatter);
    expect(salvaged.id).toBe("01JSALVAGED");
    expect(salvaged.provenance).toBe("selection");
    expect(salvaged.parent).toBeNull();
  });

  it("degrades a mangled provenance to null instead of stamping garbage", () => {
    const source = `---\nid: 01JX\nprovenance: garbage\n---\n\nBody.\n`;
    expect(salvageIdentity(source).provenance).toBeNull();
  });

  it("returns all nulls when the frontmatter fence itself is gone", () => {
    expect(salvageIdentity("just prose, no fence")).toEqual({
      id: null,
      parent: null,
      provenance: null,
    });
  });
});
