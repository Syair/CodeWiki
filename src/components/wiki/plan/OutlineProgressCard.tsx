"use client";

import {
  CheckCircle2,
  Clock3,
  Loader2,
  Radio,
  TriangleAlert,
  XCircle,
} from "lucide-react";
import { useEffect, useState } from "react";
import type { OutlineStateSnapshot } from "./types";

/** Presentation aliases derived from the server contract's single source of truth. */
export type OutlineProgress = NonNullable<OutlineStateSnapshot["progress"]>;
export type OutlineProgressStage = OutlineProgress["stage"];

type ScoutState = NonNullable<OutlineStateSnapshot["scouts"]>[number];

const HEARTBEAT_STALE_MS = 30_000;
const QUIET_ACTIVITY_MS = 10_000;

const STAGE_LABELS: Record<OutlineProgressStage, string> = {
  indexing: "Indexing repository",
  clustering: "Grouping code areas",
  scouting: "Scouting code slices",
  merging: "Merging scout results",
  proposing: "Proposing pages",
  validating: "Validating proposals",
  saving: "Saving proposals",
};

const SCOUT_STATUS_LABELS: Record<ScoutState["status"], string> = {
  queued: "Queued",
  running: "Running",
  done: "Done",
  failed: "Failed",
};

type Props = {
  state: OutlineStateSnapshot;
  /** Injected by tests and useful to callers rendering a frozen snapshot. */
  now?: number;
};

/**
 * Semantic progress for proposal runs. Every count is derived from the
 * current snapshot during render; no local copy can drift from the worker.
 */
export function OutlineProgressCard({ state, now }: Props) {
  const [clockNow, setClockNow] = useState(() => Date.now());
  useEffect(() => {
    const interval = setInterval(() => setClockNow(Date.now()), 1_000);
    return () => clearInterval(interval);
  }, []);

  const referenceNow = now ?? clockNow;
  const progress = state.progress;
  const scouts = state.scouts ?? [];
  const scoutCounts = scouts.reduce(
    (counts, scout) => {
      counts[scout.status] += 1;
      if (typeof scout.candidates === "number" && scout.candidates > 0) {
        counts.candidates += scout.candidates;
      }
      return counts;
    },
    { queued: 0, running: 0, done: 0, failed: 0, candidates: 0 },
  );
  const candidateCount =
    typeof progress?.candidateCount === "number" &&
    Number.isFinite(progress.candidateCount)
      ? Math.max(0, progress.candidateCount)
      : scoutCounts.candidates;

  const stage = progress?.stage ?? fallbackStage(state.phase);
  const stageLabel = STAGE_LABELS[stage] ?? "Planning";
  const stageStartedAt = progress?.stageStartedAt ?? state.startedAt;
  const elapsedMs = elapsedSince(stageStartedAt, referenceNow);
  const lastActivityAt = progress?.lastActivityAt ?? state.updatedAt;
  const heartbeatAt = progress?.heartbeatAt;
  const activityAgeMs = elapsedSince(lastActivityAt, referenceNow);
  const heartbeatAgeMs = heartbeatAt
    ? elapsedSince(heartbeatAt, referenceNow)
    : Number.POSITIVE_INFINITY;
  const liveness = describeLiveness({
    activityAgeMs,
    heartbeatAgeMs,
    hasHeartbeat: !!heartbeatAt,
  });
  const hasDeterminateProgress =
    typeof progress?.completed === "number" &&
    Number.isFinite(progress.completed) &&
    typeof progress.total === "number" &&
    Number.isFinite(progress.total) &&
    progress.total > 0;
  const completed = hasDeterminateProgress
    ? Math.max(0, progress?.completed ?? 0)
    : null;
  const total = hasDeterminateProgress
    ? Math.max(0, progress?.total ?? 0)
    : null;
  const percentage =
    completed !== null && total !== null
      ? total > 0
        ? Math.min(100, Math.round((completed / total) * 100))
        : 100
      : null;

  return (
    <section
      className="mt-6 rounded-lg border border-border bg-muted/20 p-4"
      aria-label="Planning progress"
      data-testid="outline-progress"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2">
          <Radio
            className={`size-4 shrink-0 ${liveness.kind === "stalled" ? "text-amber-600" : "text-indigo-600"}`}
            aria-hidden="true"
          />
          <div className="min-w-0">
            <p className="text-sm font-semibold text-foreground">{stageLabel}</p>
            <p className="text-xs text-muted-foreground">
              Stage elapsed {formatDuration(elapsedMs)}
            </p>
          </div>
        </div>
        <span
          className={`inline-flex items-center gap-1.5 rounded-full px-2 py-1 text-[10px] font-medium ${
            liveness.kind === "stalled"
              ? "bg-amber-100 text-amber-900 dark:bg-amber-950/60 dark:text-amber-100"
              : "bg-indigo-100 text-indigo-900 dark:bg-indigo-950/60 dark:text-indigo-100"
          }`}
          data-testid="planning-liveness"
        >
          {liveness.kind === "stalled" ? (
            <TriangleAlert className="size-3" aria-hidden="true" />
          ) : (
            <Loader2 className="size-3 animate-spin motion-reduce:animate-none" aria-hidden="true" />
          )}
          {liveness.label}
        </span>
      </div>

      {hasDeterminateProgress && (
        <div className="mt-4" data-testid="determinate-progress">
          <div className="mb-1.5 flex items-center justify-between gap-3 text-xs">
            <span className="text-muted-foreground">Stage progress</span>
            <span className="font-mono tabular-nums text-foreground">
              {completed} / {total}
            </span>
          </div>
          <div
            className="h-2 overflow-hidden rounded-full bg-muted"
            role="progressbar"
            aria-label={`${stageLabel} progress`}
            aria-valuemin={0}
            aria-valuemax={total ?? 0}
            aria-valuenow={Math.min(completed ?? 0, total ?? 0)}
          >
            <div
              className="h-full rounded-full bg-indigo-600 transition-[width] duration-500 dark:bg-indigo-400"
              style={{ width: `${percentage ?? 0}%` }}
            />
          </div>
        </div>
      )}

      {progress?.activeUnits && progress.activeUnits.length > 0 && (
        <p className="mt-3 text-xs text-muted-foreground">
          Active: {progress.activeUnits.join(", ")}
        </p>
      )}

      {scouts.length === 0 && typeof progress?.candidateCount === "number" && (
        <p className="mt-3 text-xs text-muted-foreground">
          {candidateCount} candidate page{candidateCount === 1 ? "" : "s"} found
        </p>
      )}

      {scouts.length > 0 && (
        <div className="mt-4 border-t border-border pt-3" data-testid="scout-progress">
          <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
            <span className="text-xs font-medium text-foreground">Scouts</span>
            <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
              {scoutCounts.done} done · {scoutCounts.running} running · {scoutCounts.queued} queued · {scoutCounts.failed} failed
            </span>
          </div>
          <p className="mt-1 text-xs text-muted-foreground">
            {candidateCount} candidate page{candidateCount === 1 ? "" : "s"} found
          </p>
          <details className="mt-2 rounded-md border border-border/70 bg-background/50 px-3 py-2">
            <summary className="cursor-pointer text-xs text-muted-foreground">
              Show scout details ({scouts.length})
            </summary>
            <ul className="mt-2 space-y-1.5" aria-label="Scout details">
              {scouts.map((scout) => (
                <ScoutRow key={scout.sliceId} scout={scout} />
              ))}
            </ul>
          </details>
        </div>
      )}

      <div className="mt-4 flex flex-wrap gap-x-4 gap-y-1 border-t border-border pt-3 text-[11px] text-muted-foreground">
        <span>Last activity {formatAge(activityAgeMs)} ago</span>
        {heartbeatAt ? (
          <span>Heartbeat {formatAge(heartbeatAgeMs)} ago</span>
        ) : (
          <span>Heartbeat not reported yet</span>
        )}
      </div>
      <p
        className={`mt-2 text-xs ${liveness.kind === "stalled" ? "text-amber-800 dark:text-amber-200" : "text-muted-foreground"}`}
        role="status"
        aria-live="polite"
      >
        {liveness.message}
      </p>
    </section>
  );
}

function ScoutRow({ scout }: { scout: ScoutState }) {
  const status = scout.status;
  const StatusIcon =
    status === "running"
      ? Loader2
      : status === "done"
        ? CheckCircle2
        : status === "failed"
          ? XCircle
          : Clock3;
  const iconClass =
    status === "running"
      ? "text-indigo-600"
      : status === "done"
        ? "text-emerald-600"
        : status === "failed"
          ? "text-red-600"
          : "text-muted-foreground/60";
  const location = scout.areaTitles.join(" ↔ ");

  return (
    <li className="flex items-start gap-2 text-xs">
      <StatusIcon
        className={`mt-0.5 size-3.5 shrink-0 ${iconClass} ${status === "running" ? "animate-spin motion-reduce:animate-none" : ""}`}
        aria-hidden="true"
      />
      <span className="min-w-0 flex-1">
        <span className="block truncate text-foreground">{location || scout.sliceId}</span>
        <span className="block text-[10px] text-muted-foreground">
          {SCOUT_STATUS_LABELS[status]}
          {typeof scout.candidates === "number" && status === "done"
            ? ` · ${scout.candidates} candidate${scout.candidates === 1 ? "" : "s"}`
            : ""}
          {scout.error ? ` · ${scout.error}` : ""}
        </span>
      </span>
    </li>
  );
}

export function fallbackStage(phase: OutlineStateSnapshot["phase"]): OutlineProgressStage {
  return phase === "surveying" ? "indexing" : "proposing";
}

export function elapsedSince(timestamp: string | undefined, now: number): number {
  if (!timestamp) return 0;
  const parsed = Date.parse(timestamp);
  if (!Number.isFinite(parsed)) return 0;
  return Math.max(0, now - parsed);
}

export function formatDuration(durationMs: number): string {
  const totalSeconds = Math.max(0, Math.floor(durationMs / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) return `${hours}h ${minutes}m`;
  if (minutes > 0) return `${minutes}m ${seconds}s`;
  return `${seconds}s`;
}

export function formatAge(ageMs: number): string {
  const totalSeconds = Math.max(0, Math.floor(ageMs / 1000));
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const minutes = Math.floor(totalSeconds / 60);
  if (minutes < 60) return `${minutes}m`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

type LivenessInput = {
  activityAgeMs: number;
  heartbeatAgeMs: number;
  hasHeartbeat: boolean;
};

type Liveness = {
  kind: "active" | "quiet" | "stalled";
  label: string;
  message: string;
};

export function describeLiveness({
  activityAgeMs,
  heartbeatAgeMs,
  hasHeartbeat,
}: LivenessInput): Liveness {
  if (!hasHeartbeat) {
    return {
      kind: "quiet",
      label: "Waiting for heartbeat",
      message: "Waiting for the agent to report its first heartbeat.",
    };
  }
  if (heartbeatAgeMs >= HEARTBEAT_STALE_MS) {
    return {
      kind: "stalled",
      label: "Heartbeat stale",
      message: "No recent heartbeat — the agent may be stalled.",
    };
  }
  if (activityAgeMs >= QUIET_ACTIVITY_MS) {
    return {
      kind: "quiet",
      label: "Agent running",
      message: "The agent is still running; waiting for output.",
    };
  }
  return {
    kind: "active",
    label: "Agent active",
    message: "The agent is active and reporting progress.",
  };
}
