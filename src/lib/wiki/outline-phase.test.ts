import { describe, it, expect } from "vitest";
import { ALLOWED, canTransition, isTerminal, type OutlinePhase } from "./outline-phase";

const PHASES: OutlinePhase[] = [
  "idle",
  "surveying",
  "outlining",
  "review",
  "batching",
  "categorizing",
  "summary",
  "error",
];

describe("outline phase transition table", () => {
  it("allows exactly the documented legal edges and nothing else", () => {
    const legal = new Set([
      "idle->surveying",
      "surveying->outlining",
      "surveying->summary",
      "surveying->error",
      "outlining->review",
      "outlining->summary",
      "outlining->error",
      "review->outlining",
      "review->batching",
      "review->idle",
      "review->error",
      "batching->categorizing",
      "batching->summary",
      "batching->error",
      "categorizing->summary",
      "categorizing->error",
      "summary->surveying",
      "summary->error",
      "error->surveying",
      "error->outlining",
      "error->error",
    ]);
    for (const from of PHASES) {
      for (const to of PHASES) {
        expect(canTransition(from, to)).toBe(legal.has(`${from}->${to}`));
      }
    }
  });

  it("only lists real phases as transition targets", () => {
    for (const from of PHASES) {
      for (const to of ALLOWED[from]) expect(PHASES).toContain(to);
    }
  });

  it("marks idle, summary, and error terminal; the rest in-flight", () => {
    expect(PHASES.filter(isTerminal)).toEqual(["idle", "summary", "error"]);
    expect(PHASES.filter((p) => !isTerminal(p))).toEqual([
      "surveying",
      "outlining",
      "review",
      "batching",
      "categorizing",
    ]);
  });

  it("only ever starts a fresh run from a terminal phase (→ surveying)", () => {
    for (const from of PHASES) {
      expect(canTransition(from, "surveying")).toBe(isTerminal(from));
    }
  });

  it("never self-loops except error (the universal escape)", () => {
    for (const p of PHASES) {
      expect(canTransition(p, p)).toBe(p === "error");
    }
  });
});
