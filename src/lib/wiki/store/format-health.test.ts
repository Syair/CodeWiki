import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { scratchDir } from "@/test/scratch-dir";
import { stateChartPage, withModel } from "@/test/state-chart-page";
import {
  _clearFormatCheckCache,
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

  it("passes a Page written by hand around a valid State chart", async () => {
    expect(await checkPageFormat(stateChartPage())).toEqual({ ok: true });
  });

  it("flags a State chart that is not valid static data", async () => {
    const check = await checkPageFormat(
      stateChartPage(withModel('to: "signed-in"', 'to: "dashboard"')),
    );
    expect(check.ok).toBe(false);
    if (!check.ok) {
      expect(check.errors.join("\n")).toContain('no state has the id "dashboard"');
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

describe("checkPageFormat memo", () => {
  beforeEach(() => _clearFormatCheckCache());

  // Every computation constructs a fresh frozen verdict, so object identity
  // across calls is the public observable of "the compile ran once".
  it("serves a byte-identical source from the memo", async () => {
    const first = await checkPageFormat(validPage);
    const second = await checkPageFormat(validPage);
    expect(second).toBe(first);
    expect(second).toEqual({ ok: true });
  });

  it("memoizes failing verdicts too", async () => {
    const broken = `${validPage}\n<Bogus />\n`;
    const first = await checkPageFormat(broken);
    const second = await checkPageFormat(broken);
    expect(second).toBe(first);
    expect(second.ok).toBe(false);
  });

  it("recomputes when the source changes", async () => {
    const passing = await checkPageFormat(validPage);
    expect(passing).toEqual({ ok: true });
    // Same page, edited: a stale hit would report ok — the memo must key on
    // the new bytes and see the freshly introduced error.
    const edited = await checkPageFormat(`${validPage}\n<Bogus />\n`);
    expect(edited.ok).toBe(false);
    if (!edited.ok) {
      expect(edited.errors.join("\n")).toContain('Disallowed component "<Bogus>"');
    }
    // Distinct byte-identical-neither sources never share a verdict object.
    const otherValid = await checkPageFormat(`${validPage}\nMore prose.\n`);
    expect(otherValid).toEqual({ ok: true });
    expect(otherValid).not.toBe(passing);
  });

  it("hands out immutable verdicts — a caller mutation throws, never corrupts", async () => {
    const check = await checkPageFormat(`${validPage}\n<Bogus />\n`);
    expect(check.ok).toBe(false);
    if (!check.ok) {
      expect(() => check.errors.push("mutated")).toThrow(TypeError);
    }
  });
});

describe("checkAllPagesFormat", () => {
  let wikiDir: string;
  beforeEach(async () => {
    wikiDir = await scratchDir("format-health-");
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

  it("lists a page with a malformed Citation in the drift health sweep", async () => {
    await writeFile(
      join(wikiDir, "bad-citation.mdx"),
      `${validPage}\nSee <Citation symbol="login" />.\n`,
      "utf8",
    );

    const malformed = await checkAllPagesFormat(wikiDir);
    expect(malformed.map((page) => page.slug)).toEqual(["bad-citation"]);
    expect(malformed[0].errors.join("\n")).toContain(
      '<Citation>: missing required "path" attribute',
    );
  });

  it("returns empty for a healthy wiki", async () => {
    await writeFile(join(wikiDir, "good.mdx"), validPage, "utf8");
    expect(await checkAllPagesFormat(wikiDir)).toEqual([]);
  });

  it("surfaces a mixed-case MDX file as a format-health failure", async () => {
    await writeFile(join(wikiDir, "Auth.MDX"), validPage, "utf8");
    const malformed = await checkAllPagesFormat(wikiDir);
    expect(malformed).toHaveLength(1);
    expect(malformed[0]).toMatchObject({
      id: null,
      slug: "Auth.MDX",
      title: "Auth.MDX",
    });
    expect(malformed[0].errors.join("\n")).toContain("noncanonical-extension");
  });

  it("keeps corpus order with more pages than the concurrency width", async () => {
    // 14 distinct-source pages (> the 8-wide pool) alternating bad/good, so
    // verdicts finish out of order and any slot mix-up shows as a reorder or a
    // good page misreported as malformed.
    const expected: string[] = [];
    for (let i = 0; i < 14; i++) {
      const n = String(i).padStart(2, "0");
      if (i % 2 === 0) {
        const slug = `p${n}-bad`;
        // No title: fails the frontmatter schema. Distinct body per page keeps
        // each source a distinct memo key, so the sweep really runs 14 checks.
        await writeFile(
          join(wikiDir, `${slug}.mdx`),
          `---\ntype: module\ngenerated_at_sha: "abc123"\n---\n\nBroken body ${i}.\n`,
          "utf8",
        );
        expected.push(slug);
      } else {
        await writeFile(
          join(wikiDir, `p${n}-good.mdx`),
          `${validPage}\nExtra prose ${i}.\n`,
          "utf8",
        );
      }
    }

    const malformed = await checkAllPagesFormat(wikiDir);
    expect(malformed.map((m) => m.slug)).toEqual(expected);
  });
});

describe("the repo's own committed corpus", () => {
  // CodeWiki's `.codewiki/` is real, agent-authored, committed pages — by far
  // the most realistic input the shared MDX/frontmatter gate will ever see.
  // Every component
  // vocabulary change, frontmatter schema change and compile-pipeline change
  // has to keep these readable, so this turns them into a regression net.
  //
  // If this fails, do not weaken it: either the change broke the format
  // contract, or a page really is malformed and the reader would show it in
  // the drift dashboard's "malformed" section.
  it("passes the format gate every page must pass", async () => {
    const wikiDir = resolve(__dirname, "..", "..", "..", "..", ".codewiki");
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

  it("reads an id followed by a comment as the id, as YAML and Monotone capture do", () => {
    // Regeneration keeps the salvaged id; `01JX # note` is no Page's id, so
    // taking the whole line would orphan every inbound CrossLink.
    const source = `---\nid: 01JX # migrated\nparent: '01JP' # filed\ntitle: [unclosed\n---\n\nBody.\n`;
    expect(salvageIdentity(source)).toEqual({ id: "01JX", parent: "01JP", provenance: null });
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
