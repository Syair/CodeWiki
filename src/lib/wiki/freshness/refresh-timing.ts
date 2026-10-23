/**
 * Per-phase timing for **Page refresh** runs (ADR-0039), persisted beside the
 * generation run reports (ADR-0056) with the same retention.
 *
 * A refresh run used to report one in-memory `elapsedMs` and nothing else, so
 * there was no history to say where a slow bulk refresh spent its time. This
 * records, per run and per grouped Agent call:
 *
 *   - `prepare`  — reading the Page, snapshotting source, the drift probe and
 *     evidence assembly (and, at run level, resolving the Freshness anchor);
 *   - `agent`    — Agent calls, including time queued behind the shared Agent
 *     capacity pool (reported separately as `capacityQueueMs`) and the pause
 *     before a transient retry;
 *   - `validate` — parsing, applying and validating proposals;
 *   - `publish`  — the locked publication tail: revision re-checks, strict
 *     capture, the gate, the write and the Routing-map rebuild. A batch
 *     group's wait for earlier groups' commits is not part of it; that is
 *     reported separately as `publishQueueMs`.
 *
 * Run-level `prepare` is wall time: it is one stage that finishes before any
 * group starts. Run-level `agent`/`validate` are *summed* over groups, which
 * run concurrently, so they can exceed `elapsedMs`; that excess is the overlap
 * the concurrent run bought. Run-level `publish` is summed too, but a run
 * commits one group at a time, so it stays within `elapsedMs`. Reports hold
 * slugs, counts and durations only — never source, prompts, or credentials.
 */

import type { Agent } from "@/lib/agents/agent";
import { persistTimingReport, timingReportId } from "@/lib/wiki/generate/generation-timing";

export type RefreshPhase = "prepare" | "agent" | "validate" | "publish";

type PhaseTotals = Record<RefreshPhase, number>;

/** Folder under the wiki cache dir; a sibling of `generation-runs`. */
export const REFRESH_TIMING_FOLDER = "refresh-runs";

/** Groups kept per report. The route caps a run at 500 Pages, i.e. 167 groups. */
const MAX_GROUP_REPORTS = 200;

export type RefreshRunStatus =
  | "running"
  | "completed"
  | "cancelled"
  | "failed"
  /** Publication would refuse the anchor (ADR-0040), so no Agent was called. */
  | "refused";

export type RefreshGroupReport = {
  index: number;
  slugs: string[];
  /** Offset of the group's start from the run's start. */
  startedAtMs: number;
  elapsedMs: number;
  agentCalls: number;
  transientRetries: number;
  capacityQueueMs: number;
  /** Time this group's accepted Pages waited behind earlier groups' commits. */
  publishQueueMs: number;
  /** `prepare` sums the members' own preparation, which ran before the group. */
  phases: PhaseTotals;
  outcomes: Record<string, number>;
};

export type RefreshRunReport = {
  version: 1;
  id: string;
  kind: "page" | "batch";
  startedAt: string;
  updatedAt: string;
  status: RefreshRunStatus;
  elapsedMs: number;
  agent: { id: string; model: string | null; effort: string | null };
  pages: number;
  groupConcurrency: number;
  phases: PhaseTotals;
  agentCalls: number;
  transientRetries: number;
  capacityQueueMs: number;
  publishQueueMs: number;
  outcomes: Record<string, number>;
  groups: RefreshGroupReport[];
  droppedGroups: number;
};

/** Where a phase's time is charged. */
export type RefreshPhaseClock = {
  measure<T>(phase: RefreshPhase, work: () => Promise<T>): Promise<T>;
};

export type RefreshGroupClock = RefreshPhaseClock & {
  /** Charge time spent elsewhere, e.g. a member's share of batch preparation. */
  add(phase: RefreshPhase, durationMs: number): void;
  /** Wrap an Agent so every call it makes is charged to this group. */
  timeAgent(agent: Agent): Agent;
  transientRetry(): void;
  /** Charge time spent queued behind this run's earlier group commits. */
  publishQueue(durationMs: number): void;
  /** Close the group with its members' outcomes. Idempotent. */
  finish(outcomes: readonly string[]): void;
};

function zeroPhases(): PhaseTotals {
  return { prepare: 0, agent: 0, validate: 0, publish: 0 };
}

function tally(outcomes: readonly string[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const outcome of outcomes) counts[outcome] = (counts[outcome] ?? 0) + 1;
  return counts;
}

const ms = (value: number): number => Math.max(0, Math.round(value));

export function createRefreshTiming(input: {
  wikiDir: string;
  agent: Pick<Agent, "id" | "model" | "effort">;
  kind: RefreshRunReport["kind"];
  pages: number;
  groupConcurrency: number;
}) {
  const started = performance.now();
  const id = timingReportId();
  const report: RefreshRunReport = {
    version: 1,
    id,
    kind: input.kind,
    startedAt: new Date().toISOString(),
    updatedAt: "",
    status: "running",
    elapsedMs: 0,
    agent: {
      id: input.agent.id,
      model: input.agent.model,
      effort: input.agent.effort,
    },
    pages: input.pages,
    groupConcurrency: input.groupConcurrency,
    phases: zeroPhases(),
    agentCalls: 0,
    transientRetries: 0,
    capacityQueueMs: 0,
    publishQueueMs: 0,
    outcomes: {},
    groups: [],
    droppedGroups: 0,
  };

  const measureInto = async <T>(
    charge: (durationMs: number) => void,
    work: () => Promise<T>,
  ): Promise<T> => {
    const start = performance.now();
    try {
      return await work();
    } finally {
      charge(performance.now() - start);
    }
  };

  return {
    id,
    /** Run-level stages that precede every group: the anchor and preparation. */
    measure<T>(phase: RefreshPhase, work: () => Promise<T>): Promise<T> {
      return measureInto((d) => (report.phases[phase] += d), work);
    },

    group(index: number, slugs: readonly string[]): RefreshGroupClock {
      const groupStart = performance.now();
      const group: RefreshGroupReport = {
        index,
        slugs: [...slugs],
        startedAtMs: ms(groupStart - started),
        elapsedMs: 0,
        agentCalls: 0,
        transientRetries: 0,
        capacityQueueMs: 0,
        publishQueueMs: 0,
        phases: zeroPhases(),
        outcomes: {},
      };
      // Member preparation belongs to the run-level wall-time stage already;
      // charging it to the run again would count it twice.
      const charge = (phase: RefreshPhase, durationMs: number) => {
        group.phases[phase] += durationMs;
        if (phase !== "prepare") report.phases[phase] += durationMs;
      };
      let finished = false;
      return {
        measure: (phase, work) => measureInto((d) => charge(phase, d), work),
        add: charge,
        timeAgent(agent) {
          return {
            ...agent,
            async invoke(prompt, opts = {}) {
              group.agentCalls += 1;
              report.agentCalls += 1;
              return measureInto(
                (d) => charge("agent", d),
                () =>
                  agent.invoke(prompt, {
                    ...opts,
                    onTiming: (event) => {
                      if (event.stage === "queue") {
                        group.capacityQueueMs += event.durationMs;
                        report.capacityQueueMs += event.durationMs;
                      }
                      opts.onTiming?.(event);
                    },
                  }),
              );
            },
          };
        },
        transientRetry() {
          group.transientRetries += 1;
          report.transientRetries += 1;
        },
        publishQueue(durationMs) {
          group.publishQueueMs += durationMs;
          report.publishQueueMs += durationMs;
        },
        finish(outcomes) {
          if (finished) return;
          finished = true;
          group.elapsedMs = ms(performance.now() - groupStart);
          group.capacityQueueMs = ms(group.capacityQueueMs);
          group.publishQueueMs = ms(group.publishQueueMs);
          for (const phase of Object.keys(group.phases) as RefreshPhase[]) {
            group.phases[phase] = ms(group.phases[phase]);
          }
          group.outcomes = tally(outcomes);
          if (report.groups.length < MAX_GROUP_REPORTS) report.groups.push(group);
          else report.droppedGroups += 1;
        },
      };
    },

    async finish(
      status: Exclude<RefreshRunStatus, "running">,
      outcomes: readonly string[],
    ): Promise<void> {
      report.status = status;
      report.elapsedMs = ms(performance.now() - started);
      report.updatedAt = new Date().toISOString();
      report.capacityQueueMs = ms(report.capacityQueueMs);
      report.publishQueueMs = ms(report.publishQueueMs);
      for (const phase of Object.keys(report.phases) as RefreshPhase[]) {
        report.phases[phase] = ms(report.phases[phase]);
      }
      report.outcomes = tally(outcomes);
      // Groups finish concurrently; the report reads in dispatch order.
      report.groups.sort((left, right) => left.index - right.index);
      await persistTimingReport(input.wikiDir, REFRESH_TIMING_FOLDER, id, report);
    },
  };
}

export type RefreshTiming = ReturnType<typeof createRefreshTiming>;
