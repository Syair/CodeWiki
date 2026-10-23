import { describe, expect, it } from "vitest";
import {
  AreaNamesSchema,
  areasToProposedPages,
  buildAreaNamingPrompt,
  validateAreaNames,
} from "./area-naming";
import { BootstrapProposedPageSchema, ProposedPageSchema } from "@/lib/wiki/planning/outline-schema";
import type { Area } from "./cluster";

const areas: Area[] = [
  { id: 0, files: ["src/lib/wiki/generate-page.ts", "src/lib/wiki/render.tsx"] },
  { id: 1, files: ["src/lib/drift/check.ts", "src/lib/drift/capture.ts"] },
];

describe("buildAreaNamingPrompt", () => {
  it("lists each Area with its files and embeds survey + title rule", () => {
    const prompt = buildAreaNamingPrompt({ areas, survey: "# Survey\nIt is a wiki generator." });
    expect(prompt).toContain("Area 0 (2 files)");
    expect(prompt).toContain("src/lib/wiki/generate-page.ts");
    expect(prompt).toContain("Area 1 (2 files)");
    expect(prompt).toContain("It is a wiki generator.");
    expect(prompt).toContain("topic noun"); // title rule present
    expect(prompt).toContain("```json");
  });

  it("caps the files shown per area", () => {
    const big: Area = { id: 0, files: Array.from({ length: 30 }, (_, i) => `src/f${i}.ts`) };
    const prompt = buildAreaNamingPrompt({ areas: [big], survey: "s", filesPerArea: 5 });
    expect(prompt).toContain("…and 25 more");
  });

  it("includes load-bearing files and import cycles when provided", () => {
    const prompt = buildAreaNamingPrompt({
      areas,
      survey: "s",
      godNodes: [
        { file: "src/lib/wiki/generate-page.ts", inDegree: 5, outDegree: 1, degree: 6 },
      ],
      cycles: [["src/a.ts", "src/b.ts"]],
    });
    expect(prompt).toContain("Cross-cutting signals");
    expect(prompt).toContain("Load-bearing files");
    expect(prompt).toContain("src/lib/wiki/generate-page.ts (imported by 5)");
    expect(prompt).toContain("Tangled coupling");
    expect(prompt).toContain("src/a.ts → src/b.ts → src/a.ts");
  });

  it("omits the signals section when there are no god nodes or cycles", () => {
    const prompt = buildAreaNamingPrompt({ areas, survey: "s" });
    expect(prompt).not.toContain("Cross-cutting signals");
  });
});

describe("validateAreaNames", () => {
  it("flags runbook-style area titles", () => {
    expect(
      validateAreaNames([{ id: 0, title: "How generation works", purpose: "x" }]),
    ).toHaveLength(1);
    expect(
      validateAreaNames([{ id: 0, title: "Page generation", purpose: "x" }]),
    ).toEqual([]);
  });
});

describe("areasToProposedPages", () => {
  const names = [
    { id: 0, title: "Page generation", purpose: "Writes wiki pages." },
    { id: 1, title: "Drift detection", purpose: "Checks citation freshness." },
  ];

  it("produces overview roots that satisfy ProposedPageSchema", () => {
    const pages = areasToProposedPages(areas, names);
    expect(pages).toHaveLength(2);
    for (const p of pages) {
      expect(p.type).toBe("overview");
      expect(() => ProposedPageSchema.parse(p)).not.toThrow();
      expect(ProposedPageSchema.parse(p)).not.toHaveProperty("area_files");
      expect(BootstrapProposedPageSchema.parse(p).area_files?.length).toBeGreaterThan(0);
    }
  });

  it("cites the area's files and embeds them in the topic", () => {
    const [page] = areasToProposedPages(areas, names);
    expect(page.candidate_references).toEqual([
      { kind: "file", path: "src/lib/wiki/generate-page.ts" },
      { kind: "file", path: "src/lib/wiki/render.tsx" },
    ]);
    expect(page.topic).toContain("src/lib/wiki/generate-page.ts");
    expect(page.title).toBe("Page generation");
  });

  it("keeps the reviewer hint bounded while carrying the full Area ledger", () => {
    const files = Array.from({ length: 60 }, (_, index) => `src/community/${index}.ts`);
    const [page] = areasToProposedPages(
      [{ id: 0, files }],
      [{ id: 0, title: "Large subsystem", purpose: "Owns the community." }],
    );
    expect(page.candidate_references).toHaveLength(20);
    expect(page.area_files).toEqual([...files].sort());
  });

  it("skips areas with no matching name", () => {
    const pages = areasToProposedPages(areas, [names[0]]);
    expect(pages).toHaveLength(1);
    expect(pages[0].title).toBe("Page generation");
  });

  it("round-trips an agent response through AreaNamesSchema", () => {
    const raw = { areas: [{ id: 0, title: "Page generation", purpose: "Writes pages." }] };
    const parsed = AreaNamesSchema.parse(raw);
    expect(parsed.areas[0].title).toBe("Page generation");
  });
});
