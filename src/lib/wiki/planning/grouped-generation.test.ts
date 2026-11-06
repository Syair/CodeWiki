import { describe, expect, it, vi } from "vitest";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { TRUNK_REMOTE_ENV } from "@/lib/git";
import { scratchDir } from "@/test/scratch-dir";
import { stampingGit } from "@/test/stamping-git";
import { CODEWIKI_PAGE_COMPLETE } from "@/lib/wiki/page/page-completeness";
import {
  buildGroupedPagePrompt,
  extractGroupedPageOutputs,
  generatePageGroup,
  MAX_GROUPED_PAGES,
  planGenerationGroups,
} from "./grouped-generation";
import type { BatchPageState } from "./outline-state";
import { createFakeAgent } from "@/test/agents";

const page = (
  id: string,
  slice = "area:auth",
  over: Partial<BatchPageState> = {},
): BatchPageState => ({
  id,
  title: id,
  type: "flow",
  topic: `Document ${id}`,
  status: "queued",
  stdout: "",
  attempts: 0,
  evidence: {
    sourceSliceIds: [slice],
    targetFiles: [],
    nearbyPageIds: [],
    areaIds: [],
    handoffs: [],
    evidenceHash: `evidence-${id}`,
    noveltyMatches: [],
  },
  ...over,
});

describe("planGenerationGroups", () => {
  it("groups only compatible Pages from one slice and caps groups at three", () => {
    const planned = planGenerationGroups([
      page("a"),
      page("b"),
      page("c"),
      page("d"),
      page("other", "area:billing"),
    ]);

    expect(MAX_GROUPED_PAGES).toBe(3);
    expect(planned.groups).toHaveLength(1);
    expect(planned.groups[0].pages.map((candidate) => candidate.id)).toEqual(["a", "b", "c"]);
    expect(planned.singles.map((candidate) => candidate.id).sort()).toEqual(["d", "other"]);
  });

  it("keeps different parent, brief, multi-slice, and evidence-free Pages single", () => {
    const planned = planGenerationGroups([
      page("a", "area:auth", { parent: "one" }),
      page("b", "area:auth", { parent: "two" }),
      page("c", "area:auth", { planningBrief: "different" }),
      page("multi", "area:auth", {
        evidence: { ...page("x").evidence!, sourceSliceIds: ["area:auth", "area:api"] },
      }),
      { ...page("none"), evidence: undefined },
    ]);

    expect(planned.groups).toEqual([]);
    expect(planned.singles).toHaveLength(5);
  });
});

describe("extractGroupedPageOutputs", () => {
  it("uses the explicit manifest and extracts each complete document independently", () => {
    const stdout = `\`\`\`json
{"pages":[{"id":"a"},{"id":"b"}]}
\`\`\`
<CODEWIKI_PAGE id="a">
\`\`\`mdx
---
title: A
---
# A
\`\`\`
${CODEWIKI_PAGE_COMPLETE}
</CODEWIKI_PAGE>
<CODEWIKI_PAGE id="b">
\`\`\`mdx
---
title: B
---
# B
\`\`\`
${CODEWIKI_PAGE_COMPLETE}
</CODEWIKI_PAGE>`;

    const outputs = extractGroupedPageOutputs(stdout, ["a", "b"]);
    expect(outputs).toHaveLength(2);
    expect(outputs.every((output) => output.source && output.complete)).toBe(true);
  });

  it("isolates a truncated or unmanifested Page without discarding a valid sibling", () => {
    const stdout = `\`\`\`json
{"pages":[{"id":"a"},{"id":"b"}]}
\`\`\`
<CODEWIKI_PAGE id="a">
\`\`\`mdx
# A
\`\`\`
${CODEWIKI_PAGE_COMPLETE}
</CODEWIKI_PAGE>
<CODEWIKI_PAGE id="b">
\`\`\`mdx
# B truncated
</CODEWIKI_PAGE>`;

    const outputs = extractGroupedPageOutputs(stdout, ["a", "b", "missing"]);
    expect(outputs[0]).toMatchObject({ pageId: "a", complete: true });
    expect(outputs[1]).toMatchObject({ pageId: "b", complete: false });
    expect(outputs[2]).toEqual({ pageId: "missing", source: null, complete: false });
  });
});

describe("buildGroupedPagePrompt", () => {
  /**
   * The header is the contract `extractGroupedPageOutputs` parses. Pinned
   * verbatim so the shared `groupedResponseContract` cannot quietly reword what
   * the Agent is told to emit; the member prompts themselves are covered by
   * `prompts.test.ts`.
   */
  it("opens with the manifest contract and joins members with a rule", () => {
    const prompt = buildGroupedPagePrompt([
      { id: "p1", title: "Alpha", prompt: "ALPHA-INSTRUCTION" },
      { id: "p2", title: "Beta", prompt: "BETA-INSTRUCTION" },
    ]);

    expect(prompt).toBe(`Generate 2 complete CodeWiki Pages in one response.

The response contract is strict:
1. Start with this exact manifest in a fenced JSON block: \`{"pages":[{"id":"p1","title":"Alpha"},{"id":"p2","title":"Beta"}]}\`.
2. Then emit one independently extractable section per manifest entry, in manifest order:
   <CODEWIKI_PAGE id="PAGE_ID">
   \`\`\`mdx
   ...the complete Page...
   \`\`\`
   CODEWIKI_PAGE_COMPLETE
   </CODEWIKI_PAGE>
3. Never combine documents or place one Page inside another Page's fence.

Each Page has its own full authoring instruction below. Follow every instruction except its single-document response framing; the grouped response contract above replaces that framing.

## p1: Alpha

ALPHA-INSTRUCTION

---

## p2: Beta

BETA-INSTRUCTION`);
  });
});

describe("generatePageGroup", () => {
  it("gives a busy provider one more attempt with the same prompt (ADR-0007)", async () => {
    const cwd = await scratchDir("grouped-generation");
    const wikiDir = join(cwd, ".codewiki");
    await mkdir(wikiDir, { recursive: true });
    vi.stubEnv(TRUNK_REMOTE_ENV, "");
    const agent = createFakeAgent({
      respond: [
        { stdout: "API Error: 529 Overloaded", stderr: "", code: 1 },
        "no grouped output",
      ],
    });
    try {
      const result = await generatePageGroup({
        pages: [page("a"), page("b")],
        agent,
        cwd,
        wikiDir,
        authority: "human",
        git: stampingGit({ cwd, dirtyFiles: [] }).git,
        transientRetryDelayMs: 0,
      });
      expect(agent.calls).toHaveLength(2);
      expect(agent.calls[1].prompt).toBe(agent.calls[0].prompt);
      expect(result.outputs.map((output) => output.pageId)).toEqual(["a", "b"]);
    } finally {
      vi.unstubAllEnvs();
      await rm(cwd, { recursive: true, force: true });
    }
  });
});
