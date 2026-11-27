import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { locatePageStateCharts } from "@/lib/wiki/page/compile-core";
import { stateChartBody } from "@/test/state-chart-page";
import {
  accuracyOf,
  citedKinds,
  evidenceKind,
  evidenceRecall,
  judgePrompt,
  judgeVerdictErrors,
  ReaderCasesSchema,
  readerPrompt,
  readKinds,
  summarize,
  trialRecord,
  withoutCharts,
  type ReaderCase,
  type ReaderTrial,
} from "./reader-eval";

const benchCase: ReaderCase = {
  id: "retry",
  question: "What happens when a Page fails?",
  gold: {
    facts: [
      { id: "failed", text: "The row shows it failed." },
      { id: "retry", text: "The Page can be retried alone." },
    ],
    evidence: { required: ["src/a.ts", "src/b.ts"], acceptable: [] },
  },
};

describe("the reader study's case file", () => {
  it("parses as committed, with two charted questions and three without", async () => {
    const file = ReaderCasesSchema.parse(parseYaml(await readFile(join(process.cwd(), "bench", "reader-cases.yaml"), "utf8")));
    expect(file.cases).toHaveLength(5);
    expect(file.cases.filter((entry) => entry.chart).length).toBe(2);
    expect(new Set(file.cases.map((entry) => entry.id)).size).toBe(5);
  });
});

describe("scoring one answer", () => {
  it("counts the gold facts the judge marks stated, and refuses a verdict that misses or invents one", () => {
    expect(accuracyOf(benchCase, { facts: [{ id: "failed", stated: true }, { id: "retry", stated: false }] })).toBe(0.5);
    expect(judgeVerdictErrors(benchCase, { facts: [{ id: "failed", stated: true }] })).toEqual([
      'The verdict has no entry for fact "retry".',
    ]);
    expect(
      judgeVerdictErrors(benchCase, {
        facts: [
          { id: "failed", stated: true },
          { id: "failed", stated: false },
          { id: "retry", stated: true },
          { id: "other", stated: true },
        ],
      }),
    ).toEqual(['Fact "failed" appears more than once.', '"other" is not a fact of this question.']);
  });

  it("counts the required files an answer cites, by file and whatever the path's spelling", () => {
    const answer = {
      answer: "…",
      evidence: [{ path: "./src/a.ts", symbol: "x" }, { path: "src\\a.ts" }, { path: "src/c.ts" }],
    };
    expect(evidenceRecall(benchCase, answer)).toBe(0.5);
  });

  it("sorts evidence by where it lives: source, a Page, the Feature map, or a chart inside a Page", () => {
    expect(evidenceKind("src/lib/x.ts")).toBe("source");
    expect(evidenceKind(".codewiki/planning-brief.mdx")).toBe("page");
    expect(evidenceKind(".codewiki/feature-map.json")).toBe("feature-map");
    expect(evidenceKind("README.md")).toBe("other");
    expect(
      citedKinds({
        answer: "…",
        evidence: [
          { path: "src/a.ts" },
          { path: ".codewiki/p.mdx" },
          { path: ".codewiki/p.mdx", chartId: "c" },
          { path: ".codewiki/feature-map.json" },
        ],
      }),
    ).toEqual({ source: 1, page: 1, "feature-map": 1, "state-chart": 1, other: 0 });
    expect(readKinds(["src/a.ts", "src/a.ts", ".codewiki/p.mdx"])).toMatchObject({ source: 1, page: 1 });
  });
});

describe("the two prompts", () => {
  it("asks the reader the same question in both conditions, naming the Feature map only as present or not", () => {
    const prompt = readerPrompt("What happens?");
    expect(prompt).toContain("What happens?");
    expect(prompt).toContain("when present, a Feature map");
    expect(readerPrompt("What happens?", ["No JSON."])).toContain("No JSON.");
  });

  it("gives the judge the facts and the answer, and tells it to read no file", () => {
    const prompt = judgePrompt(benchCase, "It fails and can be retried.");
    expect(prompt).toContain("- retry: The Page can be retried alone.");
    expect(prompt).toContain("It fails and can be retried.");
    expect(prompt).toContain("Do not read any file");
  });
});

describe("the wiki-alone condition", () => {
  it("cuts every State chart out of a Page and keeps its prose", async () => {
    const source = `---\nid: 01M7GXN0AY5VKTDC76K7WJZT9R\ntitle: Sign in\ntype: flow\n---\n\n${stateChartBody()}\nAfter the chart.\n`;
    const located = await locatePageStateCharts(source);
    if (!located.ok) throw new Error(located.errors.join(" "));

    const cut = withoutCharts(source, located.charts.map((chart) => chart.text));
    expect(cut).not.toContain("StateChart");
    expect(cut).toContain('<Citation path="src/auth.ts" symbol="login" />');
    expect(cut).toContain("After the chart.");
    expect(() => withoutCharts(cut, ["<StateChart />"])).toThrow(/not in its Page/);
  });
});

describe("a condition's summary", () => {
  const trial = (over: Partial<ReaderTrial>): ReaderTrial => ({
    caseId: "retry",
    condition: "map",
    trial: 1,
    answer: { answer: "…", evidence: [{ path: "src/a.ts" }] },
    failure: null,
    accuracy: 1,
    stated: [],
    recall: 1,
    ms: 10_000,
    calls: 1,
    rounds: 4,
    toolCalls: 3,
    inputTokens: 1000,
    outputTokens: 100,
    cachedInputTokens: 0,
    usageMeasured: true,
    reads: { source: 2, page: 1, "feature-map": 0, "state-chart": 0, other: 0 },
    cited: { source: 1, page: 0, "feature-map": 0, "state-chart": 0, other: 0 },
    ...over,
  });

  it("scores a trial with no answer as 0, keeps it in time and tokens, and leaves the other condition out", () => {
    const summary = summarize("map", [
      trial({ accuracy: 1, recall: 0.5 }),
      trial({ answer: null, failure: { at: "reader", error: "no JSON" }, accuracy: null, recall: null, ms: 30_000 }),
      trial({ condition: "wiki", accuracy: 0 }),
    ]);
    expect(summary).toMatchObject({ trials: 2, failed: 1 });
    expect(summary.accuracy).toMatchObject({ mean: 0.5, min: 0, max: 1, n: 2 });
    expect(summary.recall.mean).toBe(0.25);
    expect(summary.seconds).toMatchObject({ mean: 20, max: 30 });
    expect(summary.reads.source).toBe(2);
  });

  it("commits a trial without the text the Agents wrote", () => {
    const record = trialRecord(trial({ answer: null, failure: { at: "judge", error: "no JSON from the judge" }, accuracy: null }));
    expect(record).toMatchObject({ answered: false, failedAt: "judge", caseId: "retry" });
    expect(JSON.stringify(record)).not.toContain("no JSON");
    expect(trialRecord(trial({}))).toMatchObject({ answered: true, failedAt: null });
    expect(JSON.stringify(trialRecord(trial({})))).not.toContain("src/a.ts");
  });
});
