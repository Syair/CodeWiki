import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { GitPort } from "@/lib/git";
import { askEvidencePack, renderAskEvidence } from "./ask-evidence";
import { selectEvidencePack, type EvidenceCandidate, type EvidenceSelectionConfig } from "./pack";
import { scratchDir } from "@/test/scratch-dir";

const task = { workflow: "qa", query: "how is the pool bounded?" };
const revision = { sha: "a".repeat(40), wiki: "w1" };

function candidate(id: string, query: number, text: string, extra: Partial<EvidenceCandidate> = {}): EvidenceCandidate {
  return { id, kind: "page-section", location: {}, provenance: "test", signals: { query }, text, ...extra };
}

function words(tokens: number): string {
  return "abc ".repeat(tokens);
}

function pack(candidates: EvidenceCandidate[], config: Partial<EvidenceSelectionConfig>) {
  return selectEvidencePack({ task, revision, candidates, config });
}

/** The tool-form header the COD-204 experiment ran with. */
const TOOL_HEADER =
  "CodeWiki pre-selected these wiki passages for the question: verbatim Page prose, best match first, within a 150-token budget. Answer from them when they suffice, and quote them verbatim. Use the tools for anything they lack. A passage marked (truncated) continues on its Page.";

describe("renderAskEvidence", () => {
  const fullAndTruncated = () =>
    pack(
      [
        candidate("wiki:alpha#1", 0.9, "Alpha prose.", {
          location: { slug: "alpha", title: "Alpha", heading: "Intro" },
        }),
        candidate("wiki:beta#0", 0.8, words(400), { location: { slug: "beta", title: "Beta" } }),
      ],
      { budgetTokens: 150 },
    );

  it("renders nothing for an empty pack", () => {
    expect(renderAskEvidence(pack([], { budgetTokens: 150 }), { tools: true })).toBe("");
    expect(renderAskEvidence(pack([], { budgetTokens: 150 }), { tools: false })).toBe("");
  });

  it("marks a truncated passage and leaves a whole one unmarked", () => {
    const evidence = fullAndTruncated();
    expect(evidence.items.map((item) => item.form)).toEqual(["full", "truncated"]);
    const lines = renderAskEvidence(evidence, { tools: true }).split("\n");
    expect(lines.slice(0, 3)).toEqual(["## Evidence pack", "", TOOL_HEADER]);
    expect(lines).toContain("### [alpha] Alpha › Intro");
    expect(lines).toContain("### [beta] Beta (truncated)");
    expect(lines).toContain("Alpha prose.");
    expect(lines.join("\n")).not.toContain("(summary)");
  });

  it("marks a summary and says it is not quotable Page prose", () => {
    const evidence = pack(
      [
        candidate("wiki:gamma#2", 0.9, words(400), {
          location: { slug: "gamma", title: "Gamma", heading: "Limits" },
          summary: "Gamma › Limits: how the pool is bounded.",
        }),
      ],
      { budgetTokens: 150, overflow: "summary", minPartialTokens: 4 },
    );
    expect(evidence.items[0].form).toBe("summary");
    const rendered = renderAskEvidence(evidence, { tools: true });
    expect(rendered).toContain("### [gamma] Gamma › Limits (summary)\n\nGamma › Limits: how the pool is bounded.");
    expect(rendered).toContain("A passage marked (summary) is a stand-in, not Page prose: read its Page before quoting from it.");
    expect(renderAskEvidence(evidence, { tools: false })).toContain(
      "A passage marked (summary) is a stand-in, not Page prose: do not quote it.",
    );
  });

  it("never asks for tools in the degraded form, which has none", () => {
    const rendered = renderAskEvidence(fullAndTruncated(), { tools: false });
    expect(rendered).not.toContain("Use the tools");
    expect(rendered).toContain("Answer from them and the retrieved passages, and quote them verbatim.");
    expect(rendered).toContain("which you cannot read here: quote only what is shown");
    expect(rendered).toContain("### [beta] Beta (truncated)");
  });
});

describe("askEvidencePack", () => {
  let cwd: string;
  let wikiDir: string;

  beforeEach(async () => {
    cwd = await scratchDir("ask-evidence-");
    wikiDir = join(cwd, ".codewiki");
    await mkdir(wikiDir, { recursive: true });
    await writeFile(
      join(wikiDir, "pool.mdx"),
      [
        "---",
        "id: pg_pool",
        "title: Capacity pool",
        "type: flow",
        `generated_at_sha: ${"0".repeat(40)}`,
        "references: []",
        "---",
        "",
        "The pool bounds concurrent invocations.",
        "",
      ].join("\n"),
      "utf8",
    );
  });

  afterEach(async () => {
    await rm(cwd, { recursive: true, force: true });
  });

  function gitWith(headFullSha: GitPort["headFullSha"]): GitPort {
    return {
      // An abbreviation's length depends on the clone, so the pack never uses it.
      headSha: async () => ({ ok: true, value: "abcdef1" }),
      headFullSha,
    } as Partial<GitPort> as GitPort;
  }

  it("records the full HEAD sha as the revision", async () => {
    const sha = "abcdef1".padEnd(40, "0");
    const evidence = await askEvidencePack(
      { cwd, wikiDir },
      "how is the pool bounded?",
      {},
      gitWith(async () => ({ ok: true, value: sha })),
    );
    expect(evidence.revision.sha).toBe(sha);
    expect(evidence.items.map((item) => item.id)).toEqual(["wiki:pool#0"]);
  });

  it("records no sha when git cannot answer or throws", async () => {
    const failed = await askEvidencePack(
      { cwd, wikiDir },
      "pool",
      {},
      gitWith(async () => ({ ok: false, cause: "git-failed" })),
    );
    const threw = await askEvidencePack(
      { cwd, wikiDir },
      "pool",
      {},
      gitWith(async () => {
        throw new Error("spawn failed");
      }),
    );
    expect(failed.revision.sha).toBeNull();
    expect(threw.revision.sha).toBeNull();
    expect(threw.packId).toBe(failed.packId);
  });
});
