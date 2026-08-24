import { describe, expect, it } from "vitest";
import { flagRunbookTitle, validateTitle } from "./title-rule";

describe("flagRunbookTitle", () => {
  // The actual runbook titles from the dogfood wiki — all must be flagged.
  it.each([
    "How npx codewiki boots",
    "How the multi-project switch works",
    "How CodeWiki Computes Page Relatedness",
    "Finding and running local agent CLIs",
    "From .mdx file to rendered wiki page",
    "Page generation flow",
    "Per-page regeneration flow",
    "Command-palette search flow",
    "Citation Peek Flow",
    "Drift detection (today vs. planned)",
  ])("flags runbook title: %s", (title) => {
    expect(flagRunbookTitle(title)).not.toBeNull();
  });

  // Topic-noun titles — must pass clean.
  it.each([
    "Page generation",
    "Boot sequence",
    "Agent detection",
    "Drift detection",
    "Rendering & UI components",
    "Multi-project switching",
    "Page identity",
    "Local agents",
    "HTTP API surface",
    "Outline pipeline",
    "Validation pipeline",
    "Two contracts for external agents",
    "Page relatedness",
  ])("accepts topic noun: %s", (title) => {
    expect(flagRunbookTitle(title)).toBeNull();
  });

  it("treats leading gerunds as guidance rather than a hard grammar verdict", () => {
    expect(flagRunbookTitle("Rendering & UI components")).toBeNull();
  });

  it("does not false-positive on 'Workflow' (no trailing-flow boundary)", () => {
    expect(flagRunbookTitle("Workflow engine")).toBeNull();
  });

  it("handles empty/blank titles without throwing", () => {
    expect(flagRunbookTitle("")).toBeNull();
    expect(flagRunbookTitle("   ")).toBeNull();
  });
});

describe("validateTitle", () => {
  it("returns ok for a topic noun", () => {
    expect(validateTitle("Page generation")).toEqual({ ok: true });
  });
  it("returns an error for a runbook title", () => {
    const r = validateTitle("Page generation flow");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors[0]).toMatch(/process word/);
  });
});
