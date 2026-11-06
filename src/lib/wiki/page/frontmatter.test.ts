import { parse } from "yaml";
import { describe, expect, it } from "vitest";
import {
  bodyAfterFrontmatter,
  frontmatterBlock,
  frontmatterBounds,
  joinPage,
  parseFrontmatterScalars,
  readFrontmatterScalar,
  requoteFrontmatter,
  splitPage,
} from "./frontmatter";

const VALID = `---
title: Login flow
type: flow
generated_at_sha: abc123
references:
  - kind: symbol
    path: src/auth/login.ts
    symbol: loginHandler
---

Body text.
`;

describe("splitPage", () => {
  it("splits valid frontmatter and body", () => {
    const page = splitPage(VALID);
    expect(page).not.toBeNull();
    expect(page!.frontmatter.title).toBe("Login flow");
    expect(page!.frontmatter.references).toHaveLength(1);
    expect(page!.body).toBe("Body text.\n");
  });

  it("returns null when there is no frontmatter", () => {
    expect(splitPage("# Just markdown")).toBeNull();
  });

  it("returns null when the closing fence is missing", () => {
    expect(splitPage("---\ntitle: x\n")).toBeNull();
  });

  it("returns null on unparseable YAML", () => {
    expect(splitPage("---\ntitle: [unclosed\n---\n\nbody")).toBeNull();
  });

  it("returns null when required keys are missing", () => {
    expect(splitPage("---\ntitle: x\n---\n\nbody")).toBeNull();
  });

  it("handles CRLF pages without folding \\r into scalars", () => {
    const crlf = VALID.replace(/\n/g, "\r\n");
    const page = splitPage(crlf);
    expect(page).not.toBeNull();
    expect(page!.frontmatter.generated_at_sha).toBe("abc123");
  });

  it("keeps unknown keys in the raw data", () => {
    const source = `---\ntitle: x\ntype: flow\ngenerated_at_sha: a\ncustom_key: kept\n---\n\nbody`;
    const page = splitPage(source);
    expect(page!.data.custom_key).toBe("kept");
  });
});

describe("joinPage", () => {
  it("round-trips a page, preserving keys outside the schema", () => {
    const source = `---\ntitle: x\ntype: flow\ngenerated_at_sha: a\ncustom_key: kept\n---\n\nbody\n`;
    const page = splitPage(source)!;
    const rejoined = joinPage(page.data, page.body);
    const reparsed = splitPage(rejoined)!;
    expect(reparsed.frontmatter.title).toBe("x");
    expect(reparsed.data.custom_key).toBe("kept");
    expect(reparsed.body).toBe(page.body);
  });

  it("serializes mutations made to the raw data", () => {
    const page = splitPage(VALID)!;
    const refs = page.data.references as Record<string, unknown>[];
    refs[0].body_hash = "deadbeefdeadbeef";
    const reparsed = splitPage(joinPage(page.data, page.body))!;
    const ref = reparsed.frontmatter.references[0];
    expect(ref.kind).toBe("symbol");
    if (ref.kind === "symbol") {
      expect(ref.body_hash).toBe("deadbeefdeadbeef");
    }
  });
});

describe("coercible-scalar recovery (sci-notation shas)", () => {
  const page = (sha: string, title = "Login flow") =>
    `---\ntitle: ${title}\ntype: flow\ngenerated_at_sha: ${sha}\nreferences: []\n---\n\nBody.\n`;

  it("recovers a sci-notation-shaped short sha instead of dropping the page", () => {
    const split = splitPage(page("9e55896"));
    expect(split).not.toBeNull();
    expect(split!.frontmatter.generated_at_sha).toBe("9e55896");
  });

  it("recovers an all-digit sha", () => {
    expect(splitPage(page("1234567"))!.frontmatter.generated_at_sha).toBe("1234567");
  });

  it("leaves a normal hex sha (with letters) untouched", () => {
    expect(splitPage(page("06eb106"))!.frontmatter.generated_at_sha).toBe("06eb106");
  });

  it("does not mangle a normal string title", () => {
    expect(
      splitPage(page("06eb106", "How retries back off"))!.frontmatter.title,
    ).toBe("How retries back off");
  });

  it("re-serializes the recovered sha as a quoted string that round-trips", () => {
    const split = splitPage(page("9e55896"))!;
    const out = joinPage(split.data, split.body);
    expect(out).toMatch(/generated_at_sha: ["']9e55896["']/);
    expect(splitPage(out)!.frontmatter.generated_at_sha).toBe("9e55896");
  });

  it("protects every string key the schema declares, not a hand-kept list", () => {
    // `purpose` was missing from the old list: a numeric-looking one dropped the Page.
    const split = splitPage(
      "---\ntitle: T\ntype: flow\npurpose: 2024\ngenerated_at_sha: abc1234\n---\n\nBody.\n",
    );
    expect(split?.frontmatter.purpose).toBe("2024");
  });
});

describe("frontmatterBounds", () => {
  it("locates the YAML, the closing fence and the next line", () => {
    const source = "---\ntitle: T\n---\n\nBody.\n";
    const bounds = frontmatterBounds(source)!;
    expect(source.slice(bounds.yamlStart, bounds.yamlEnd)).toBe("title: T");
    expect(source.slice(bounds.fenceEnd)).toBe("\n\nBody.\n");
    expect(source.slice(bounds.bodyStart)).toBe("\nBody.\n");
    expect(frontmatterBlock(source)).toBe("title: T");
    expect(bodyAfterFrontmatter(source)).toBe("\nBody.\n");
  });

  it("reads a source with no block, or an unclosed one, as all body", () => {
    expect(frontmatterBounds("# Title\n")).toBeNull();
    expect(frontmatterBounds("---\ntitle: T\n")).toBeNull();
    expect(bodyAfterFrontmatter("# Title\n")).toBe("# Title\n");
    expect(bodyAfterFrontmatter("---\ntitle: T\n---")).toBe("");
  });
});

describe("nested Location commits (ADR-0059)", () => {
  const page = (refs: string) =>
    `---\ntitle: T\ntype: flow\ngenerated_at_sha: abc1234\nreferences:\n${refs}---\n\nBody.\n`;

  it("reads an indented located_at YAML would coerce to a number as the sha it is", () => {
    const split = splitPage(
      page(
        [
          "  - kind: symbol",
          "    path: src/a.ts",
          "    symbol: a",
          "    located_at: 123456789012",
          "  - kind: file",
          "    path: src/b.ts",
          "    located_at: 1234e5678901",
          "  - located_at: 000012345678",
          "    kind: lines",
          "    path: src/c.ts",
          "    lines: [1, 9]",
          "",
        ].join("\n"),
      ),
    );
    expect(split).not.toBeNull();
    expect(split!.frontmatter.references.map((ref) => ref.located_at)).toEqual([
      "123456789012",
      "1234e5678901",
      "000012345678",
    ]);
    // Nothing else nested is touched: lines stay numbers.
    const lines = split!.frontmatter.references[2];
    expect(lines.kind === "lines" && lines.lines).toEqual([1, 9]);
  });

  it("reads a sequence item at column 0 too, and leaves hex and quoted values alone", () => {
    const split = splitPage(
      page(
        [
          "- located_at: 9e5589612345",
          "  kind: file",
          "  path: src/a.ts",
          "- kind: file",
          "  path: src/b.ts",
          "  located_at: '777777777777'",
          "- kind: file",
          "  path: src/c.ts",
          "  located_at: 06eb106abcde",
          "",
        ].join("\n"),
      ),
    );
    expect(split!.frontmatter.references.map((ref) => ref.located_at)).toEqual([
      "9e5589612345",
      "777777777777",
      "06eb106abcde",
    ]);
  });

  it("round-trips a recovered value as a quoted string", () => {
    const split = splitPage(page("  - kind: file\n    path: src/a.ts\n    located_at: 123456789012\n"))!;
    const out = joinPage(split.data, split.body);
    expect(out).toMatch(/located_at: ["']123456789012["']/);
    expect(splitPage(out)!.frontmatter.references[0].located_at).toBe("123456789012");
  });

  it("does not quote a nested key that is not a Location commit", () => {
    // `symbol: 1234` stays YAML's number, so the Reference fails validation as before.
    expect(splitPage(page("  - kind: symbol\n    path: src/a.ts\n    symbol: 1234\n"))).toBeNull();
  });
});

/**
 * The reader's MDX compile parses frontmatter itself, so it is handed the
 * source requoted as every other read requotes it; nothing else may change.
 */
describe("requoteFrontmatter", () => {
  const source = (eol: string) =>
    [
      "---",
      "title: T",
      "type: flow",
      "generated_at_sha: 1234567",
      "references:",
      "  - kind: file",
      "    path: src/a.ts",
      "    located_at: 1234e5678901",
      "---",
      "",
      "Body with generated_at_sha: 1234567 in prose.",
      "",
    ].join(eol);

  it("quotes exactly what splitPage quotes, and leaves the body byte for byte", () => {
    const out = requoteFrontmatter(source("\n"));
    expect(out).toBe(
      source("\n")
        .replace("generated_at_sha: 1234567\n", 'generated_at_sha: "1234567"\n')
        .replace("located_at: 1234e5678901", 'located_at: "1234e5678901"'),
    );
    const yaml = parse(out.slice(4, out.indexOf("\n---", 3))) as {
      generated_at_sha: unknown;
      references: Array<{ located_at: unknown }>;
    };
    expect(yaml.generated_at_sha).toBe("1234567");
    expect(yaml.references[0].located_at).toBe("1234e5678901");
    expect(out.split("\n")).toHaveLength(source("\n").split("\n").length);
  });

  it("keeps a CRLF page's line breaks", () => {
    const out = requoteFrontmatter(source("\r\n"));
    expect(out).toContain('generated_at_sha: "1234567"\r\n');
    expect(out).toContain('    located_at: "1234e5678901"\r\n---');
    expect(out.replace(/"/g, "")).toBe(source("\r\n"));
  });

  it("returns a source with nothing to quote, or no frontmatter, unchanged", () => {
    const plain = "---\ntitle: T\ngenerated_at_sha: abc1234\n---\n\nBody.\n";
    expect(requoteFrontmatter(plain)).toBe(plain);
    expect(requoteFrontmatter("# No frontmatter\n")).toBe("# No frontmatter\n");
    expect(requoteFrontmatter("---\ntitle: 1234567\n")).toBe("---\ntitle: 1234567\n");
  });
});

describe("parseFrontmatterScalars", () => {
  it("reads each top-level scalar as YAML does, from a block YAML rejects", () => {
    const source = [
      "---",
      "id: 01JX # migrated",
      'title: "Login # flow" # quoted',
      "type: C# notes",
      "purpose: # none yet",
      "references: [unclosed",
      "  nested: skipped",
      "---",
      "",
      "Body.",
    ].join("\r\n");
    expect(parseFrontmatterScalars(source)).toEqual({
      id: "01JX",
      title: "Login # flow",
      type: "C# notes",
      references: "[unclosed",
    });
  });

  it("agrees with the YAML parser on a block it accepts", () => {
    const source = "---\nid: 01JX # migrated\ntitle: Login flow\nparent: '01JP'\n---\n\nBody.\n";
    const parsed = parse(frontmatterBlock(source)!) as Record<string, string>;
    expect(parseFrontmatterScalars(source)).toEqual(parsed);
  });

  it("reads nothing from a source with no closed block", () => {
    expect(parseFrontmatterScalars("---\nid: 01JX\n")).toEqual({});
    expect(parseFrontmatterScalars("id: 01JX\n")).toEqual({});
  });
});

describe("readFrontmatterScalar", () => {
  it("ends a plain scalar inside a flow collection at its delimiter", () => {
    expect(readFrontmatterScalar(" abc123 }", { flow: true }).value).toBe("abc123");
    expect(readFrontmatterScalar(" abc123, lines: [1]", { flow: true }).value).toBe("abc123");
    expect(readFrontmatterScalar(" abc123, def").value).toBe("abc123, def");
  });
});
