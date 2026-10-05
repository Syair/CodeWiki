/**
 * A `codewiki sweep --refresh --json` record for the pr and pr-body tests,
 * built by hand so they need no Agent run. SweepReportSchema validates it
 * where it is read, so a schema change that leaves it behind fails loudly.
 */

import type { SweepReport } from "@/cli/sweep-schema";

export type RefreshRecord = SweepReport & { run: NonNullable<SweepReport["run"]> };

export function sweepRecord(sha: string): RefreshRecord {
  const figures = {
    citingPages: 1,
    unreadable: 0,
    needAttention: 1,
    byAction: { refresh: 1, regenerate: 0, revalidate: 0, investigate: 0 },
    byDrift: { fresh: 0, stale: 1, broken: 0, unknown: 0 },
    byRemedy: { pull: 0, "fetch-full-history": 0, "fetch-then-confirm": 0 },
    wrongRepository: 0,
    lag: { known: 1, unknown: 0, unknownByCause: {}, p50: 1, p90: 1, max: { commits: 1, spanMs: 1000 } },
    oldestAnchor: null,
  };
  return {
    schemaVersion: 1,
    mode: "refresh",
    target: { source: "/repo", wiki: "/repo/.codewiki" },
    authority: "human",
    basis: {
      trunk: "main",
      trunkDetected: true,
      trunkBasis: { ref: "origin/main", tip: sha, label: `origin/main@${sha.slice(0, 12)}`, tipAt: 0, unpushed: null },
      failure: null,
      head: sha,
      tracking: { ref: "origin/main", tip: sha },
      local: { tip: sha },
      comparison: { trackingOnly: 0, localOnly: 0 },
      lastFetchAt: null,
      shallow: false,
      partialFilters: [],
      gitVersion: "2.45.0",
      shape: "in-repo",
      codeRoot: { state: "n/a", value: null },
      identityError: null,
      facts: [],
    },
    summary: { ...figures, citingNothing: 0, areas: { ...figures, citingPages: 0, needAttention: 0 } },
    selection: { selected: [{ slug: "alpha", staleRatio: 0.5, lagCommits: 1 }], skipped: [], deferred: [] },
    caps: { maxPages: null, maxAgentCalls: null, maxEstTokens: null },
    run: {
      agent: { id: "claude", model: "opus", effort: "high" },
      anchor: { sha, trunk: "main", ref: "origin/main" },
      stoppedBy: null,
      metrics: { agentCalls: 1, inputTokens: 100, outputTokens: 20, elapsedMs: 4000 },
      pages: [{ slug: "alpha", status: "updated", message: "Refreshed 1 localized edit.", editsApplied: 1 }],
    },
  };
}
