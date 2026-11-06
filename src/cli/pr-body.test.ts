import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sweepRecord, type RefreshRecord } from "@/test/sweep-record";
import { run } from "./main";
import { renderPrBody } from "./pr-body";
import { SweepReportSchema } from "./sweep-schema";
import { scratchDir } from "@/test/scratch-dir";

const SHA = "0123456789abcdef0123456789abcdef01234567";
const BASE = "fedcba9876543210fedcba9876543210fedcba98";

/** A `--since` plan, as `codewiki sweep --refresh --since <rev> --json` records it. */
function impactPlan(reviewCount: number): NonNullable<RefreshRecord["impact"]> {
  return {
    version: 1,
    planId: "abcdef0123456789".repeat(4),
    mode: "expanded",
    revision: { before: BASE, after: SHA },
    since: { revision: "origin/main", commit: "9".repeat(40), ancestor: false },
    changed: { files: 3, withSymbols: 3, unsupported: [] },
    selected: [{ slug: "alpha", reason: "direct-stale", confidence: 1, evidenceId: "e-alpha" }],
    excluded: [{ slug: "omega", reason: "direct-fresh", confidence: 0 }],
    revalidate: [],
    review: Array.from({ length: reviewCount }, (_, i) => ({
      slug: `dep-${String(i).padStart(2, "0")}`,
      confidence: 2 / 3,
      evidenceId: `e-${i}`,
    })),
    fallback: null,
    estimate: { agentCalls: 1, inputTokens: 1000, agentCallsAvoided: 1, inputTokensAvoided: 1000 },
    uncertainty: ["No grammar for src/x.rb: Pages citing them | are refreshed\nwithout a per-symbol check."],
  };
}

function record(edit: (report: RefreshRecord) => void = () => {}) {
  const report = sweepRecord(SHA);
  edit(report);
  return SweepReportSchema.parse(report);
}

describe("renderPrBody", () => {
  it("names the Run anchor, the Agent and each Page's outcome", () => {
    const body = renderPrBody(record());
    expect(body).toContain("Refreshed **1 of 1 Page** with `claude` (opus, high) at Run anchor `origin/main@0123456789ab`.");
    expect(body).toContain("- Lag counted at `origin/main@0123456789ab` · in-repo");
    expect(body).toContain("- 1 of 1 citing Page needed attention (1 refresh)");
    expect(body).toContain("| `alpha` | updated | 1 | Refreshed 1 localized edit. |");
    expect(body).toContain("- [ ] Each refreshed Page's edits match the code at `origin/main@0123456789ab`");
    expect(body).toContain("- [ ] `codewiki index --check` passes");
  });

  it("spells the run's elapsed time as the web app does", () => {
    const body = renderPrBody(record((report) => {
      if (report.run) report.run.metrics.elapsedMs = 183_400;
    }));
    expect(body).toContain("- 1 Agent call · 100 input / 20 output tokens · 3m 3s");
  });

  it("puts a person's follow-up for each Page the run could not finish on the checklist", () => {
    const body = renderPrBody(
      record((report) => {
        report.run.pages.push(
          { slug: "beta", status: "revalidation-required", message: "Still | accurate\nas written.", editsApplied: null },
          { slug: "gamma", status: "needs-full-repair", message: "Too much changed.", editsApplied: null },
        );
        report.run.stoppedBy = "max-agent-calls";
        report.selection.deferred.push({ slug: "delta", staleRatio: 0.2, lagCommits: null });
        report.selection.skipped.push({ slug: "omega", reason: "regenerate", detail: "Stale and far behind" });
      }),
    );
    expect(body).toContain("| `beta` | revalidation-required | – | Still \\| accurate as written. |");
    expect(body).toContain("run `codewiki revalidate beta` from a terminal");
    expect(body).toContain("`gamma`: needs a full repair");
    expect(body).toContain("- Stopped early: max-agent-calls.");
    expect(body).toContain("- Deferred past --max-pages: `delta`");
    expect(body).toContain("- `omega`: regenerate (Stale and far behind)");
  });

  it("carries a --since plan and puts each Page it lists for review on the checklist", () => {
    const body = renderPrBody(record((report) => void (report.impact = impactPlan(1))));
    expect(body).toContain(
      "- Scoped to `fedcba987654..0123456789ab` (3 changed files, plan `abcdef012345`): 1 to refresh, 1 to review, 1 excluded",
    );
    expect(body).toContain("- `origin/main` (`999999999999`) is not an ancestor of HEAD; planned from their merge base");
    expect(body).toContain("- Note: No grammar for src/x.rb: Pages citing them \\| are refreshed without a per-symbol check.");
    expect(body).toContain(
      "- [ ] `dep-00`: reached only through an import (confidence 0.67); if it still holds, run " +
        "`codewiki revalidate dep-00` from a terminal, otherwise regenerate it from /wiki/dep-00",
    );
    expect(body).not.toContain("Fell back");
    // The checklist still ends with the index check.
    expect(body.trimEnd().endsWith("- [ ] `codewiki index --check` passes")).toBe(true);
  });

  it("names a --since plan's fallback, and bounds a long review list", () => {
    const body = renderPrBody(
      record((report) => {
        report.impact = { ...impactPlan(23), fallback: "graph-unavailable" };
        report.impact.since.ancestor = true;
      }),
    );
    expect(body).toContain("- Fell back to every Page citing a changed file: graph-unavailable");
    expect(body).not.toContain("is not an ancestor of HEAD");
    expect(body).toContain("`dep-19`");
    expect(body).not.toContain("`dep-20`");
    expect(body).toContain("- [ ] And 3 more Pages to review, listed in the sweep record (`impact.review`)");
  });

  it("leaves the plan out of a record without one", () => {
    expect(renderPrBody(record())).not.toContain("### Impact plan");
  });

  it("says a run that selected nothing changed nothing", () => {
    const body = renderPrBody(
      SweepReportSchema.parse({ ...sweepRecord(SHA), run: null }),
    );
    expect(body).toContain("this run changed nothing");
    expect(body).not.toContain("### Pages");
  });
});

describe("codewiki pr-body", () => {
  let dir: string;
  const io = () => {
    const out = { stdout: "", stderr: "" };
    return {
      out,
      io: {
        stdout: (text: string) => void (out.stdout += text),
        stderr: (text: string) => void (out.stderr += text),
        cwd: dir,
        env: {},
        interactive: false,
      },
    };
  };

  beforeAll(async () => {
    dir = await scratchDir("codewiki-pr-body-");
    await writeFile(join(dir, "sweep.json"), JSON.stringify(sweepRecord(SHA)), "utf8");
    await writeFile(
      join(dir, "dry.json"),
      JSON.stringify({ ...sweepRecord(SHA), mode: "dry-run", run: null }),
      "utf8",
    );
    await writeFile(join(dir, "other.json"), JSON.stringify({ schemaVersion: 1, pages: [] }), "utf8");
  });

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("prints the body for a refresh record", async () => {
    const { io: cli, out } = io();
    expect(await run(["pr-body", "--from", "sweep.json"], cli)).toBe(0);
    expect(out.stdout).toContain("## CodeWiki sweep");
  });

  it("refuses a dry run, which changed no Page", async () => {
    const { io: cli, out } = io();
    expect(await run(["pr-body", "--from", "dry.json"], cli)).toBe(64);
    expect(out.stderr).toContain("records a dry run");
  });

  it("refuses a file that is not a sweep record", async () => {
    const { io: cli, out } = io();
    expect(await run(["pr-body", "--from", "other.json"], cli)).toBe(64);
    expect(out.stderr).toContain("is not a codewiki sweep --json record");
  });

  it("requires --from", async () => {
    const { io: cli, out } = io();
    expect(await run(["pr-body"], cli)).toBe(64);
    expect(out.stderr).toContain("--from <sweep.json> is required");
  });
});
