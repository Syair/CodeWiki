import { describe, expect, it } from "vitest";
import { effort, experimentPrompt, model, plan, slot } from "./experiment-live";
import { aggregate, assess } from "./experiment-score";
import { scenarios } from "./scenarios";
import { maxCalls, type Arm } from "./tools";

const reader = { tool: "read", input: ["checkout/index.js", "receipt/amount.js"], error: false };
const answer = JSON.stringify({
  impacts: [
    { file: "checkout/index.js", reach: "direct", edit: "rename", test: "loader" },
    { file: "receipt/amount.js", reach: "indirect", edit: "fix upstream", test: "amount" },
  ],
  gaps: [],
});
const review = { edits: true, tests: true };

function sample(arm: Arm, id = "catalog") {
  const condition = plan(1).find(c => c.arm === arm && c.spec.id === id && c.phase === "cold" && c.inventory === "listed")!;
  const initial = arm === "B" ? { tool: "summary", routing: { selected: "full" } } :
    arm === "C" ? { tool: "hint", routing: { selected: "hint", targets: ["checkout/index.js"] } } : null;
  return {
    schema: "workspace-impact-progressive/live-1", arm, label: slot(condition), case: id,
    phase: "cold", repetition: 1, inventory: "listed", model, resolved: [model], effort, maxCalls,
    machine: { cpu: "test" }, cliVersion: "test", change: "diff", snapshot: "fixture",
    status: "success", exit: 0, initial, calls: [reader], prepMs: 5, elapsedMs: 12,
    usage: { input_tokens: arm === "B" ? 30 : 10, cache_creation_input_tokens: 1, cache_read_input_tokens: 4, output_tokens: 5 },
    answer,
  };
}

describe("progressive trial protocol", () => {
  it("counterbalances every change and separates repetitions from independent changes", () => {
    const rows = plan(3);
    expect(new Set(rows.map(slot)).size).toBe(scenarios.length * 4 * 2 * 2 * 3);
    expect(rows.slice(0, 4).map(r => r.arm)).toEqual(["A", "B", "C", "D"]);
    expect(rows.slice(4, 8).map(r => r.arm)).toEqual(["B", "C", "D", "A"]);
    expect(() => plan(0)).toThrow();
    expect(() => plan(21)).toThrow();
  });

  it("gives every arm the same supplied change, with no hidden inventory in open discovery", () => {
    const f = { diff: "shared change", files: { "hidden/name.js": "private text" } };
    for (const c of plan(1)) {
      const { prompt } = experimentPrompt(c, f);
      expect(prompt).toContain(f.diff);
      expect(prompt.includes("hidden/name.js")).toBe(c.inventory === "listed");
      expect(prompt).not.toMatch(/private text|receipt\/amount|witness|gold|mail\/Paid|checkout\/index|fixture|expected result 125/);
      if (c.arm === "A" || c.arm === "D") expect(prompt).not.toContain("used one call");
    }
  });

  it("counts reported cache tokens, separates source fallback and leaves underpowered intervals empty", () => {
    const rows = (["A", "B", "C", "D"] as const).map(arm => assess(sample(arm), review));
    expect(rows[2]).toMatchObject({ useful: true, fallback: true, tokens: 20, loadedMs: 17, calls: 2, reads: 2 });
    const report = aggregate(rows);
    expect(report.matched["listed/cold/http"][1]).toMatchObject({
      treatment: "D", baseline: "B", changes: 1, pairs: 1,
      metrics: { tokenRatio: { estimate: 0.5, oneSided95: null }, indirectRecallDelta: { estimate: 0 } },
    });
    expect(report.retrospectiveRegret[0].extraTokens).toBe(0);
    expect(report.matchedByWorkload["listed/cold/small"]).toEqual(report.matched["listed/cold/http"]);
    expect(report.observed["listed/cold/http/C"].successful).toMatchObject({
      ordinaryInput: 10, cacheCreation: 1, cacheRead: 4, output: 5, tokensObserved: 20, hintAttempts: 1,
    });
    expect(aggregate(rows.map(row => ({ ...row, behavior: null }))).retrospectiveRegret[0].extraTokens).toBeNull();
    expect(() => aggregate([...rows, rows[0]])).toThrow("Duplicate");
  });

  it("keeps failed, malformed, mixed-model, over-budget and mismatched trials visible", () => {
    const a = sample("A");
    for (const change of [
      { calls: [] }, { timedOut: true }, { resolved: [model, "other"] }, { calls: Array(13).fill(reader) },
      { calls: [reader, { tool: "hint", error: false, input: [] }] },
      { priming: { ms: 10 } }, { exit: 1 }, { initial: sample("B").initial },
    ]) expect(assess({ ...a, ...change }).status).toBe("invalid-condition");
    expect(() => assess({ ...a, phase: "warm" })).toThrow("Condition");
    expect(assess({ ...a, answer: "unfinished" }).status).toBe("invalid-answer");
    const failed = assess({ ...a, status: "failed", timedOut: true, usage: undefined });
    expect(assess({ ...a, usage: { input_tokens: 10 } })).toMatchObject({
      status: "invalid-condition", tokens: null, ok: false,
    });
    expect(failed).toMatchObject({ ok: false, tokens: null, highMisses: 2 });
    const report = aggregate([failed]);
    expect(report.incompleteOrFailed).toHaveLength(1);
    expect(report.observed["listed/cold/http/A"].failureAsMiss).toMatchObject({
      highMisses: 2, timedOut: 1, missingUsage: 1, direct: { recall: 0, precision: null },
    });
    const mixed = (["A", "B", "C", "D"] as const).map(arm =>
      assess({ ...sample(arm), snapshot: arm === "D" ? "changed" : "fixture" }));
    expect(aggregate(mixed).matched).toEqual({});
  });

  it("withholds pooled estimates for environment or within-change snapshot drift across matched blocks", () => {
    const arms = ["A", "B", "C", "D"] as const;
    const first = arms.map(arm => assess(sample(arm)));
    const second = (override: object) => arms.map(arm => {
      const row = sample(arm);
      return assess({ ...row, repetition: 2, label: row.label.slice(0, -1) + "2", ...override });
    });
    const same = aggregate([...first, ...second({})]);
    expect(same.withheld).toHaveLength(0);
    expect(same.matched["listed/cold/http"][0]).toMatchObject({ changes: 1, pairs: 2 });
    for (const change of [{ machine: { cpu: "other" } }, { cliVersion: "other" }, { snapshot: "other" }]) {
      const report = aggregate([...first, ...second(change)]);
      expect(report.matched).toEqual({});
      expect(report.matchedByWorkload).toEqual({});
      expect(report.withheld).toEqual(["listed/cold/http", "listed/cold/small"]);
      expect(report.observed["listed/cold/http/D"].successful.runs).toBe(2);
    }
    const large = arms.map(arm => assess(sample(arm, "shipments")));
    const bySize = aggregate([...first, ...large]).matchedByWorkload;
    expect(Object.keys(bySize).sort()).toEqual(["listed/cold/complex", "listed/cold/small"]);
  });

  it("uses null for zero denominators and counts claims about unaffected consumers", () => {
    const local = sample("D", "local");
    const harmless = assess({ ...local, answer: '{"impacts":[],"gaps":["not certain"]}' });
    const result = aggregate([harmless]).observed["listed/cold/local/D"].successful;
    expect(result.direct).toMatchObject({ recall: null, precision: null });
    expect(result.reportedGaps).toBe(1);
    const misleading = assess({ ...local, answer: answer.replace("checkout/index.js", "ledger/index.js") });
    expect(misleading.negatives).toBe(1);
    expect(assess({ ...sample("A"), answer: answer.replace('"direct"', '"indirect"') }).wrongReach).toBe(1);
  });

  it("distinguishes late optional hints, skipped queries and expansion before issuance", () => {
    const d = sample("D");
    const hint = { tool: "hint", error: false, input: ["auto"], routing: { selected: "hint", targets: ["checkout/index.js"] } };
    const expansion = { tool: "expand", error: false, input: ["alias"] };
    expect(assess(d).mode).toBe("independent");
    expect(assess({ ...d, calls: [reader, hint] })).toMatchObject({ hint: true, useful: false, fallback: false });
    expect(assess({ ...d, calls: [reader, expansion, hint] }).ok).toBe(false);
    expect(assess({ ...d, calls: [hint, expansion, reader] })).toMatchObject({ useful: true, expansions: 1, ok: true });
  });
});
