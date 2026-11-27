import { describe, expect, it } from "vitest";
import type { StateChartModel } from "./state-chart";
import { diffStateChart, isUnchangedChart, sameStateChart } from "./state-chart-diff";

const BASE: StateChartModel = {
  version: 1,
  id: "sign-in",
  actor: "Visitor",
  task: "Sign in",
  scope: "The form.",
  abstraction: "One state per screen.",
  initial: "form",
  states: [
    { id: "form", label: "The form", kind: "initial" },
    { id: "checking", label: "Checking", kind: "waiting" },
    { id: "done", label: "Signed in", kind: "final" },
  ],
  transitions: [
    { id: "submit", from: "form", event: "Submits", to: "checking", effect: "A spinner", evidenceKeys: ["a"] },
    { id: "accept", from: "checking", event: "Accepted", to: "done", effect: "The app", evidenceKeys: ["b"] },
  ],
  unknowns: [],
  unverified: [],
  outOfScope: [],
} as unknown as StateChartModel;

describe("diffStateChart", () => {
  it("names every state and transition a change adds, removes or changes, by id, with the changed fields", () => {
    const after = structuredClone(BASE) as StateChartModel & { transitions: { evidenceKeys: string[] }[] };
    after.task = "Sign in to the app";
    after.states = [after.states[0], after.states[1], { id: "locked", label: "Locked out", kind: "final" }] as never;
    after.transitions = [
      { ...after.transitions[0], effect: "A spinner, then the result", evidenceKeys: ["a", "c"] },
      { id: "lock", from: "checking", event: "Too many tries", to: "locked", effect: "A lock notice", evidenceKeys: ["d"] },
    ] as never;

    expect(diffStateChart(BASE, after)).toEqual({
      chartId: "sign-in",
      fields: ["task"],
      states: [
        { id: "locked", change: "added" },
        { id: "done", change: "removed" },
      ],
      transitions: [
        { id: "submit", change: "changed", fields: ["effect", "evidenceKeys"] },
        { id: "lock", change: "added" },
        { id: "accept", change: "removed" },
      ],
    });
  });

  it("reads a new chart as every part added", () => {
    const diff = diffStateChart(null, BASE);
    expect(diff.fields).toEqual([]);
    expect(diff.states.map((part) => part.change)).toEqual(["added", "added", "added"]);
    expect(diff.transitions.map((part) => part.id)).toEqual(["submit", "accept"]);
  });

  it("finds nothing changed in the same model written with its keys in another order", () => {
    const reordered = JSON.parse(JSON.stringify({ ...BASE, states: BASE.states, actor: BASE.actor })) as StateChartModel;
    const shuffled = Object.fromEntries(Object.entries(reordered).reverse()) as StateChartModel;
    expect(isUnchangedChart(diffStateChart(BASE, shuffled))).toBe(true);
    expect(sameStateChart(BASE, shuffled)).toBe(true);
  });
});
