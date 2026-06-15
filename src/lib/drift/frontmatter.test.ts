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
