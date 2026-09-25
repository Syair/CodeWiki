import { describe, expect, it } from "vitest";
import { joinPage, splitPage } from "./frontmatter";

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
