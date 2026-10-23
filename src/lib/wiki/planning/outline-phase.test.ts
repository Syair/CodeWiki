import { describe, it, expect } from "vitest";
import {
  ALLOWED,
  canTransition,
  isPrePublicationPhase,
  isTerminal,
  type OutlinePhase,
} from "./outline-phase";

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
      "outlining->review",
      "outlining->summary",
      "review->outlining",
      "review->batching",
      "review->idle",
      "batching->categorizing",
      "batching->summary",
      "categorizing->summary",
      "error->outlining",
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

  it("only ever starts a fresh run from idle — every start resets the store first", () => {
    // `planning-ops.startPlanning` calls `resetState` before its first
    // transition, so a new run always begins from a fresh `idle` and never
    // from the `summary`/`error` it was resting in. Edges from those phases to
    // `surveying` existed in the table for a path that does not exist.
    for (const from of PHASES) {
      expect(canTransition(from, "surveying")).toBe(from === "idle");
    }
  });

  it("never self-loops", () => {
    for (const p of PHASES) expect(canTransition(p, p)).toBe(false);
  });

  it("keeps failure out of the table — setError is an out-of-band edge", () => {
    // A failure has to land from any phase, so `setError` bypasses
    // `transitionPhase` and this table never sees the move. Listing `→ error`
    // edges here suggested a guard that does not exist.
    for (const from of PHASES) expect(canTransition(from, "error")).toBe(false);
  });

  it("gives summary no outgoing edge — a finished run leaves only by reset", () => {
    for (const to of PHASES) expect(canTransition("summary", to)).toBe(false);
  });

  it("publication begins at batching — review is the last pre-publication phase", () => {
    const pre = PHASES.filter(isPrePublicationPhase);
    expect(pre).toEqual(["idle", "surveying", "outlining", "review"]);
    expect(isPrePublicationPhase("batching")).toBe(false);
    expect(isPrePublicationPhase("categorizing")).toBe(false);
  });
});
