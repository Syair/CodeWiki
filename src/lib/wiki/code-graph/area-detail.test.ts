import { describe, expect, it } from "vitest";
import { createFakeAgent } from "@/lib/agents";
import {
  areaFilesFromReferences,
  buildAreaDetailPrompt,
  proposeAreaDetail,
} from "./area-detail";
import type { Reference } from "../schema";

const fence = (json: string) => "```json\n" + json + "\n```";

const goodDetail = JSON.stringify({
  pages: [
    {
      title: "Outline pipeline",
      type: "flow",
      purpose: "How the outline pass works.",
      topic: "Document the outline pipeline.",
      candidate_references: [{ kind: "file", path: "src/lib/wiki/outline-run.ts" }],
    },
    {
      title: "Page schema",
      type: "module",
      purpose: "The frontmatter schema.",
      topic: "Document the page schema.",
      candidate_references: [],
    },
  ],
});

describe("areaFilesFromReferences", () => {
  it("extracts unique sorted file paths from any reference kind", () => {
    const refs: Reference[] = [
      { kind: "file", path: "src/b.ts" },
      { kind: "symbol", path: "src/a.ts", symbol: "f" },
      { kind: "file", path: "src/b.ts" }, // dup
      { kind: "lines", path: "src/c.ts", lines: [1, 5] },
    ];
    expect(areaFilesFromReferences(refs)).toEqual(["src/a.ts", "src/b.ts", "src/c.ts"]);
  });
});

describe("buildAreaDetailPrompt", () => {
  it("scopes to the area's files and title, embeds the title rule", () => {
    const prompt = buildAreaDetailPrompt({
      areaTitle: "Page generation",
      files: ["src/lib/wiki/outline-run.ts", "src/lib/wiki/generate-page.ts"],
    });
    expect(prompt).toContain('"Page generation"');
    expect(prompt).toContain("src/lib/wiki/outline-run.ts");
    expect(prompt).toContain("NOT `overview`");
    expect(prompt).toContain("topic noun");
  });

  it("caps the file list", () => {
    const files = Array.from({ length: 50 }, (_, i) => `src/f${i}.ts`);
    const prompt = buildAreaDetailPrompt({ areaTitle: "A", files, filesLimit: 10 });
    expect(prompt).toContain("…and 40 more");
  });

  it("includes documented intent markers when provided", () => {
    const prompt = buildAreaDetailPrompt({
      areaTitle: "A",
      files: ["src/a.ts"],
      markers: [{ kind: "WHY", text: "debounce avoids thrashing", file: "src/a.ts", line: 12 }],
    });
    expect(prompt).toContain("Documented intent");
    expect(prompt).toContain("- src/a.ts:12 [WHY] debounce avoids thrashing");
  });

  it("omits the intent section when there are no markers", () => {
    const prompt = buildAreaDetailPrompt({ areaTitle: "A", files: ["src/a.ts"] });
    expect(prompt).not.toContain("Documented intent");
  });
});

describe("proposeAreaDetail", () => {
  it("returns validated detail pages on a clean response", async () => {
    const agent = createFakeAgent({ respond: fence(goodDetail) });
    const r = await proposeAreaDetail({
      areaTitle: "Page generation",
      files: ["src/lib/wiki/outline-run.ts"],
      agent,
    });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.pages).toHaveLength(2);
      expect(r.pages.map((p) => p.type)).toEqual(["flow", "module"]);
    }
  });

  it("retries on a runbook title then succeeds", async () => {
    const bad = JSON.stringify({
      pages: [
        { title: "How outlining works", type: "flow", purpose: "x", topic: "y", candidate_references: [] },
      ],
    });
    const agent = createFakeAgent({ respond: [fence(bad), fence(goodDetail)] });
    const r = await proposeAreaDetail({ areaTitle: "A", files: ["src/x.ts"], agent });
    expect(r.ok).toBe(true);
    expect(agent.calls).toHaveLength(2);
  });

  it("fails after maxAttempts on bad JSON", async () => {
    const agent = createFakeAgent({ respond: "nope" });
    const r = await proposeAreaDetail({ areaTitle: "A", files: ["src/x.ts"], agent, maxAttempts: 2 });
    expect(r.ok).toBe(false);
    expect(agent.calls).toHaveLength(2);
  });
});
