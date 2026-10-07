import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  BLESSED_RESULTS_DIR,
  LOCAL_RESULTS_DIR,
  newRunId,
  projectTrial,
  renderReport,
  resultsDir,
  toJsonl,
  writeRunArtifacts,
} from "./serialize";
import type { BenchFingerprint, BenchTrial, RunAggregate } from "./types";

function trial(over: Partial<BenchTrial> = {}): BenchTrial {
  return {
    runId: "bench-20260829-1830-ab12",
    caseId: "flow-agent-capacity-pool",
    workflow: "flow",
    trialIndex: 0,
    durationMs: 22_400,
    success: true,
    scores: { recall: 0.6666666666, precision: 0.8, f1: 0.7272727 },
    toolRetrieval: { source: "unavailable" },
    usage: { source: "provider", value: { inputTokens: 1000, outputTokens: 200 } },
    telemetry: {
      terminalReason: "completed",
      apiRounds: { source: "provider", value: 6 },
      toolCalls: { source: "provider", value: { read_file: 4 } },
      retries: { source: "provider", value: 0 },
    },
    failure: null,
    notes: { validationAttempt: 1 },
    ...over,
  };
}

function fingerprint(caseSet: "smoke" | "blessed"): BenchFingerprint {
  return {
    environment: { manifestDigest: "abc123", caseSet, scorerVersion: 1, trials: 5 },
    treatment: {
      agent: {
        id: "deepseek",
        model: "deepseek-v4-flash",
        effort: "high",
        transport: "api",
        version: null,
      },
      repositoryAccess: { qa: "full", flow: "full", diff: "full" },
      budgets: {
        maxToolRounds: 24,
        maxToolResultChars: 80_000,
        maxInvocationToolChars: 1_000_000,
        maxOutputTokens: 64_000,
      },
      promptTemplateDigest: "tpl-1",
      codewikiSha: "0d5ad65",
    },
  };
}

const run: RunAggregate = {
  runId: "bench-20260829-1830-ab12",
  fingerprint: fingerprint("blessed"),
  cases: [
    {
      caseId: "flow-agent-capacity-pool",
      workflow: "flow",
      n: 5,
      successRate: 0.8,
      scores: {
        recall: { p50: 0.6667, p95: 0.8333, mean: 0.7 },
        precision: { p50: 0.8, p95: 1, mean: 0.85 },
        f1: { p50: 0.727, p95: 0.9, mean: 0.77 },
      },
      efficiency: {
        durationMs: { p50: 25_000, p95: 78_600, mean: 35_780 },
        apiRounds: { source: "provider", value: { p50: 7, p95: 19, mean: 9.2 } },
        inputTokens: { source: "provider", value: { p50: 1000, p95: 1400, mean: 1100 } },
        outputTokens: { source: "provider", value: { p50: 200, p95: 260, mean: 210 } },
      },
      retrieval: {
        recallAt5: { source: "provider", value: { p50: 0.5, p95: 1, mean: 0.6 } },
        reciprocalRank: { source: "unavailable" },
      },
      failures: { "tool-budget-exhausted": 1 },
    },
  ],
};

describe("newRunId", () => {
  it("builds a sortable id from an injected clock", () => {
    expect(newRunId(new Date("2026-08-29T18:30:00Z"), "ab12")).toBe(
      "bench-20260829-1830-ab12",
    );
  });

  it("sorts lexicographically in chronological order", () => {
    const early = newRunId(new Date("2026-08-29T09:00:00Z"), "aaaa");
    const late = newRunId(new Date("2026-08-29T18:30:00Z"), "aaaa");

    expect([late, early].sort()).toEqual([early, late]);
  });
});

describe("resultsDir", () => {
  it("keeps a smoke run out of the committed results tree", () => {
    expect(resultsDir("smoke")).toBe(LOCAL_RESULTS_DIR);
    expect(resultsDir("blessed")).toBe(BLESSED_RESULTS_DIR);
  });
});

describe("projectTrial", () => {
  it("rounds scores so a float tail cannot make two equal runs differ", () => {
    const p = projectTrial(trial()) as { scores: { recall: number } };

    expect(p.scores.recall).toBe(0.6667);
  });

  it("preserves unavailable as a value distinct from zero", () => {
    const p = projectTrial(trial()) as { toolRetrieval: { source: string; value?: unknown } };

    expect(p.toolRetrieval).toEqual({ source: "unavailable" });
    expect(p.toolRetrieval.value).toBeUndefined();
  });

  it("keeps the estimated provenance rather than flattening it to provider", () => {
    const p = projectTrial(
      trial({ usage: { source: "estimated", value: { inputTokens: 4, outputTokens: 2 } } }),
    ) as { usage: { source: string } };

    expect(p.usage.source).toBe("estimated");
  });

  it("omits optional usage fields the transport could not observe", () => {
    const p = projectTrial(trial()) as { usage: { value: Record<string, unknown> } };

    expect("cachedInputTokens" in p.usage.value).toBe(false);
  });

  it("drops any field not named in the projection", () => {
    const contaminated = { ...trial(), rawPrompt: "SECRET SOURCE CODE" } as BenchTrial;

    expect(JSON.stringify(projectTrial(contaminated))).not.toContain("SECRET");
  });

  it("carries a bounded failure category through unchanged", () => {
    const p = projectTrial(trial({ failure: "tool-budget-exhausted" })) as {
      failure: string;
    };

    expect(p.failure).toBe("tool-budget-exhausted");
  });
});

describe("toJsonl", () => {
  it("writes one parseable record per line, newline-terminated", () => {
    const text = toJsonl([trial({ trialIndex: 0 }), trial({ trialIndex: 1 })]);
    const lines = text.trimEnd().split("\n");

    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[1]).trialIndex).toBe(1);
    expect(text.endsWith("\n")).toBe(true);
  });
});

describe("renderReport", () => {
  it("prints percentiles as p50/p95 so the pathological run stays visible", () => {
    const md = renderReport(run);

    expect(md).toContain("25000 / 78600");
    expect(md).toContain("7 / 19");
  });

  it("reports read-path Recall@5 beside the efficiency columns", () => {
    const md = renderReport(run);

    expect(md).toContain("read R@5 (p50/p95)");
    expect(md).toContain("0.5 / 1");
  });

  it("names the treatment that produced the numbers", () => {
    const md = renderReport(run);

    expect(md).toContain("deepseek-v4-flash");
    expect(md).toContain("effort `high`");
    expect(md).toContain("tpl-1");
  });

  it("renders an unavailable metric as such, never as zero", () => {
    const md = renderReport({
      ...run,
      cases: [
        {
          ...run.cases[0],
          efficiency: { ...run.cases[0].efficiency, apiRounds: { source: "unavailable" } },
        },
      ],
    });

    expect(md).toContain("unavailable");
  });

  it("marks an estimated metric so it is not read as measured", () => {
    const md = renderReport({
      ...run,
      cases: [
        {
          ...run.cases[0],
          efficiency: {
            ...run.cases[0].efficiency,
            apiRounds: { source: "estimated", value: { p50: 7, p95: 19, mean: 9 } },
          },
        },
      ],
    });

    expect(md).toContain("(est.)");
  });

  it("warns that a smoke run is not a baseline", () => {
    const md = renderReport({ ...run, fingerprint: fingerprint("smoke") });

    expect(md).toContain("not a baseline");
  });

  it("omits the smoke warning from a blessed run", () => {
    expect(renderReport(run)).not.toContain("not a baseline");
  });

  it("lists failure categories with their counts", () => {
    expect(renderReport(run)).toContain("tool-budget-exhausted");
  });
});

describe("writeRunArtifacts", () => {
  it("writes three artifacts under the committed tree for a blessed run", async () => {
    const root = await mkdtemp(join(tmpdir(), "codewiki-bench-out-"));
    const written = await writeRunArtifacts(root, run, [trial()]);

    expect(written.dir).toContain(join("bench", "results"));
    expect(await readFile(written.reportPath, "utf8")).toContain("# Benchmark run");
    expect(JSON.parse(await readFile(written.aggregatePath, "utf8")).runId).toBe(run.runId);
    expect(JSON.parse((await readFile(written.trialsPath, "utf8")).trim()).caseId).toBe(
      "flow-agent-capacity-pool",
    );
  });

  it("keeps a smoke run out of the committed tree", async () => {
    const root = await mkdtemp(join(tmpdir(), "codewiki-bench-out-"));
    const written = await writeRunArtifacts(
      root,
      { ...run, fingerprint: fingerprint("smoke") },
      [trial()],
    );

    expect(written.dir).toContain(join("bench", "local"));
    expect(written.dir).not.toContain(join("bench", "results"));
  });
});
