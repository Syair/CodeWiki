import { describe, expect, it } from "vitest";
import {
  CandidateReferenceSchema,
  MAX_CANDIDATE_REFERENCES,
  MAX_OUTLINE_PAGES,
  MAX_SCOUT_FILES,
  MAX_SCOUT_CANDIDATES,
  MAX_SCOUT_HANDOFFS,
  ProposedPageSchema,
  ProposalSetSchema,
} from "./outline-schema";
import { MAX_SLICE_TARGETS } from "./planning-slices";

const page = (overrides: Record<string, unknown> = {}) => ({
  title: "A page",
  type: "module",
  purpose: "Why the page exists.",
  topic: "Document the page.",
  candidate_references: [],
  ...overrides,
});

describe("outline output cardinality limits", () => {
  it("aligns agent output limits with the supported planning slice bounds", () => {
    expect(MAX_OUTLINE_PAGES).toBe(24);
    expect(MAX_SCOUT_CANDIDATES).toBe(MAX_OUTLINE_PAGES);
    expect(MAX_SCOUT_HANDOFFS).toBe(MAX_OUTLINE_PAGES);
    expect(MAX_SCOUT_FILES).toBe(MAX_SLICE_TARGETS);
  });

  it("rejects an oversized outline deterministically", () => {
    const result = ProposalSetSchema.safeParse({
      pages: Array.from({ length: MAX_OUTLINE_PAGES + 1 }, () => page()),
    });

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.issues[0]?.path).toEqual(["pages"]);
  });

  it("rejects an oversized candidate-reference list at the JSON boundary", () => {
    const result = ProposedPageSchema.safeParse(
      page({
        candidate_references: Array.from({ length: MAX_CANDIDATE_REFERENCES + 1 }, (_, i) => ({
          kind: "file",
          path: `src/file-${i}.ts`,
        })),
      }),
    );

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.issues[0]?.path).toEqual(["candidate_references"]);
  });

  it("bounds individual reference strings as well as their cardinality", () => {
    const result = CandidateReferenceSchema.safeParse({
      kind: "symbol",
      path: "src/file.ts",
      symbol: "x".repeat(513),
    });

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.issues[0]?.path).toEqual(["symbol"]);
  });
});
