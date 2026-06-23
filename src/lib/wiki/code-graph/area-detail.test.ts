import { describe, expect, it, vi } from "vitest";
import {
  areaFilesFromReferences,
  buildAreaDetailPrompt,
  proposeAreaDetail,
} from "./area-detail";
import type { Invoke } from "./area-outline";
import type { Reference } from "../schema";

const ok = (stdout: string): ReturnType<Invoke> =>
  Promise.resolve({ stdout, code: 0, stderr: "" });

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
});

describe("proposeAreaDetail", () => {
  it("returns validated detail pages on a clean response", async () => {
    const invoke = vi.fn<Invoke>(() => ok("```json\n" + goodDetail + "\n```"));
    const r = await proposeAreaDetail({
      areaTitle: "Page generation",
      files: ["src/lib/wiki/outline-run.ts"],
      invoke,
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
    const invoke = vi
      .fn<Invoke>()
      .mockReturnValueOnce(ok("```json\n" + bad + "\n```"))
      .mockReturnValueOnce(ok("```json\n" + goodDetail + "\n```"));
    const r = await proposeAreaDetail({ areaTitle: "A", files: ["src/x.ts"], invoke });
    expect(r.ok).toBe(true);
    expect(invoke).toHaveBeenCalledTimes(2);
  });

  it("fails after maxAttempts on bad JSON", async () => {
    const invoke = vi.fn<Invoke>(() => ok("nope"));
    const r = await proposeAreaDetail({ areaTitle: "A", files: ["src/x.ts"], invoke, maxAttempts: 2 });
    expect(r.ok).toBe(false);
    expect(invoke).toHaveBeenCalledTimes(2);
  });
});
