import { describe, expect, it } from "vitest";
import { buildOnePagePublication } from "./revision";

const PAGE = `---
id: page-1
title: Private tracer
type: flow
generated_at_sha: abc1234
references: []
---

# Private tracer

One validated page.
`;

describe("buildOnePagePublication", () => {
  it("keeps source and wiki revisions independent and deterministic", () => {
    const first = buildOnePagePublication({
      slug: "private-tracer",
      mdx: PAGE,
      sourceRef: "main",
      sourceCommitSha: "abc1234",
    });
    const retry = buildOnePagePublication({
      slug: "private-tracer",
      mdx: PAGE,
      sourceRef: "feature",
      sourceCommitSha: "def5678",
    });
    expect(retry.wikiRevision).toBe(first.wikiRevision);
    expect(retry.sourceRevision).not.toEqual(first.sourceRevision);
    expect(first.page.mdx).toBe(PAGE);
  });

  it("changes the wiki revision when page content changes", () => {
    const first = buildOnePagePublication({
      slug: "private-tracer",
      mdx: PAGE,
      sourceRef: "main",
      sourceCommitSha: "abc1234",
    });
    const changed = buildOnePagePublication({
      slug: "private-tracer",
      mdx: PAGE.replace("One validated page.", "Changed content."),
      sourceRef: "main",
      sourceCommitSha: "abc1234",
    });
    expect(changed.wikiRevision).not.toBe(first.wikiRevision);
  });

  it("rejects malformed or unidentifiable pages before network I/O", () => {
    expect(() =>
      buildOnePagePublication({
        slug: "bad",
        mdx: "# no frontmatter",
        sourceRef: "main",
        sourceCommitSha: "abc1234",
      }),
    ).toThrow(/frontmatter/);
  });
});
