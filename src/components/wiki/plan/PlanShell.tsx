"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  Sparkles,
  Loader2,
  AlertCircle,
  ArrowRight,
  RefreshCw,
} from "lucide-react";
import type {
  OutlineStateSnapshot,
  Agent,
  OutlinePhase,
} from "./types";
import { isTerminalPhase } from "./types";
import { SurveyView } from "./SurveyView";
import { ReviewView } from "./ReviewView";
import { BatchProgressView } from "./BatchProgressView";
import { SummaryView } from "./SummaryView";

const POLL_INTERVAL_MS = 1000;

export function PlanShell() {
  const [state, setState] = useState<OutlineStateSnapshot | null>(null);
  const [agents, setAgents] = useState<Agent[] | null>(null);
  const [selectedAgentId, setSelectedAgentId] = useState<string>("");
  const [actionError, setActionError] = useState<string | null>(null);
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const fetchState = useCallback(async () => {
    try {
      const res = await fetch("/api/outline/state", { cache: "no-store" });
      if (!res.ok) return;
      const data = (await res.json()) as OutlineStateSnapshot;
      setState(data);
    } catch {
      // network blip — keep polling
    }
  }, []);

  // Initial state + agent load. setState happens inside async callbacks, but
  // the React 19 lint rule still flags the await chain as effect-bound state.
  // This is the canonical "fetch on mount" pattern — disable explicitly.
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void fetchState();
    void fetch("/api/agents", { cache: "no-store" })
      .then((r) => r.json() as Promise<{ agents: Agent[] }>)
      .then((d) => {
        setAgents(d.agents);
        const first = d.agents.find((a) => a.available);
        if (first) setSelectedAgentId(first.id);
      })
      .catch(() => setAgents([]));
  }, [fetchState]);

  // Polling while non-terminal.
  useEffect(() => {
    if (!state) return;
    const stopPoll = () => {
      if (pollRef.current) {
        clearInterval(pollRef.current);
        pollRef.current = null;
      }
    };
    if (isTerminalPhase(state.phase)) {
      stopPoll();
      return stopPoll;
    }
    if (pollRef.current) return stopPoll;
    pollRef.current = setInterval(fetchState, POLL_INTERVAL_MS);
    return stopPoll;
  }, [state?.phase, fetchState, state]);

  const agent = agents?.find((a) => a.id === selectedAgentId) ?? null;
  const availableAgents = agents?.filter((a) => a.available) ?? [];

  const handleStart = async () => {
    if (!agent) return;
    setActionError(null);
    const res = await fetch("/api/outline/start", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ agentId: agent.id }),
    });
    if (!res.ok) {
      setActionError(await res.text());
      // A 409 means a run is already in flight that this view didn't know
      // about — re-fetch so the UI repaints to that run (where Cancel lives)
      // instead of stranding the user on the start screen.
      void fetchState();
      return;
    }
    void fetchState();
  };

  const handleApprove = async (pageIds: string[]) => {
    if (!agent) return;
    setActionError(null);
    const res = await fetch("/api/outline/approve", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ agentId: agent.id, pageIds }),
    });
    if (!res.ok) {
      setActionError(await res.text());
      return;
    }
    void fetchState();
  };

  const handleRepropose = async () => {
    if (!agent) return;
    setActionError(null);
    const res = await fetch("/api/outline/re-propose", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ agentId: agent.id }),
    });
    if (!res.ok) {
      setActionError(await res.text());
      return;
    }
    void fetchState();
  };

  const handleCancel = async () => {
    setActionError(null);
    const res = await fetch("/api/outline/cancel", { method: "POST" });
    if (!res.ok) {
      setActionError(await res.text());
      return;
    }
    void fetchState();
  };

  const handleRetry = async (pageId: string) => {
    if (!agent) return;
    setActionError(null);
    const res = await fetch("/api/outline/retry", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ agentId: agent.id, pageId }),
    });
    if (!res.ok) {
      setActionError(await res.text());
      return;
    }
    void fetchState();
  };

  const handleStartOver = async () => {
    setActionError(null);
    // Reset back to idle by cancelling — cancel on error/summary is a no-op
    // server-side but here we want to clear local state for a fresh start.
    await fetch("/api/outline/cancel", { method: "POST" });
    // Replace state in place with an idle skeleton so the user lands on the
    // start screen without waiting for a poll.
    setState((s) =>
      s
        ? { ...s, phase: "idle", errorMessage: undefined, draftPages: [], batch: [] }
        : s,
    );
  };

  if (!state) {
    return (
      <div className="flex h-full items-center justify-center text-sm text-muted-foreground">
        <Loader2 className="mr-2 size-4 animate-spin" />
        Loading…
      </div>
    );
  }

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      {actionError && (
        <ActionErrorBanner
          message={actionError}
          onDismiss={() => setActionError(null)}
        />
      )}

      {state.phase === "idle" && (
        <IdleView
          agents={agents}
          availableAgents={availableAgents}
          agent={agent}
          setSelectedAgentId={setSelectedAgentId}
          existingPagesCount={state.existingPages.length}
          onStart={handleStart}
        />
      )}

      {(state.phase === "surveying" || state.phase === "outlining") && (
        <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
          <CancelStrip
            label={
              state.phase === "surveying"
                ? "Surveying codebase…"
                : "Drafting page proposals…"
            }
            onCancel={handleCancel}
          />
          <SurveyView state={state} />
        </div>
      )}

      {state.phase === "review" && (
        <ReviewView
          state={state}
          agent={agent}
          onMutated={fetchState}
          onApprove={handleApprove}
          onRepropose={handleRepropose}
          onCancel={handleCancel}
        />
      )}

      {state.phase === "batching" && (
        <BatchProgressView
          state={state}
          agent={agent}
          onCancel={handleCancel}
          onRetry={handleRetry}
        />
      )}

      {state.phase === "summary" && (
        <SummaryView
          state={state}
          agent={agent}
          onCancel={handleCancel}
          onRetry={handleRetry}
        />
      )}

      {state.phase === "error" && (
        <ErrorView
          state={state}
          phaseAtError={describePriorPhase(state)}
          onStartOver={handleStartOver}
          onRepropose={
            state.surveyMarkdown ? handleRepropose : undefined
          }
        />
      )}
    </div>
  );
}

function ActionErrorBanner({
  message,
  onDismiss,
}: {
  message: string;
  onDismiss: () => void;
}) {
  return (
    <div className="flex items-center gap-2 border-b border-red-300 bg-red-50 px-6 py-2 text-xs text-red-900 dark:border-red-900 dark:bg-red-950/40 dark:text-red-100">
      <AlertCircle className="size-3.5 shrink-0" />
      <span className="flex-1">{message}</span>
      <button
        onClick={onDismiss}
        className="rounded p-1 text-red-700 hover:bg-red-100 dark:text-red-300 dark:hover:bg-red-900"
      >
        ×
      </button>
    </div>
  );
}

function CancelStrip({
  label,
  onCancel,
}: {
  label: string;
  onCancel: () => Promise<void>;
}) {
  return (
    <div className="flex items-center gap-3 border-b border-border bg-muted/20 px-6 py-2 text-xs">
      <Loader2 className="size-3.5 animate-spin text-indigo-600" />
      <span className="font-medium">{label}</span>
      <button
        onClick={() => onCancel()}
        className="ml-auto rounded-md border border-border bg-background px-2.5 py-1 hover:bg-muted"
      >
        Cancel
      </button>
    </div>
  );
}

function IdleView({
  agents,
  availableAgents,
  agent,
  setSelectedAgentId,
  existingPagesCount,
  onStart,
}: {
  agents: Agent[] | null;
  availableAgents: Agent[];
  agent: Agent | null;
  setSelectedAgentId: (id: string) => void;
  existingPagesCount: number;
  onStart: () => Promise<void>;
}) {
  const isRegen = existingPagesCount > 0;
  return (
    <div className="mx-auto flex max-w-2xl flex-1 flex-col items-center justify-center gap-6 px-8 py-16">
      <div className="rounded-full bg-primary/10 p-4">
        <Sparkles className="size-8 text-primary" />
      </div>
      <div className="text-center">
        <h1 className="text-3xl font-semibold tracking-tight">
          {isRegen ? "Plan new pages" : "Plan your wiki"}
        </h1>
        <p className="mt-3 text-sm text-muted-foreground">
          {isRegen
            ? `CodeWiki will survey the codebase, then propose new pages that complement your ${existingPagesCount} existing page${existingPagesCount === 1 ? "" : "s"}. You'll review and approve before any generation runs.`
            : "CodeWiki will survey the codebase, then propose a set of wiki pages. You'll review and approve the outline before per-page generation runs."}
        </p>
      </div>

      <div className="w-full rounded-lg border border-border bg-muted/20 p-5">
        <p className="mb-2 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
          Agent
        </p>
        {agents === null ? (
          <div className="flex items-center gap-2 text-xs text-muted-foreground">
            <Loader2 className="size-3.5 animate-spin" />
            Detecting…
          </div>
        ) : availableAgents.length === 0 ? (
          <p className="rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-900 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-100">
            No coding agents found on PATH. Install <code>claude</code> or{" "}
            <code>codex</code> and refresh.
          </p>
        ) : (
          <ul className="space-y-1.5">
            {availableAgents.map((a) => {
              const selected = a.id === agent?.id;
              return (
                <li key={a.id}>
                  <button
                    onClick={() => setSelectedAgentId(a.id)}
                    className={`flex w-full items-start gap-3 rounded-md border px-3 py-2 text-left transition-colors ${
                      selected
                        ? "border-primary bg-primary/5"
                        : "border-border hover:bg-muted/50"
                    }`}
                  >
                    <span
                      className={`mt-0.5 size-3 shrink-0 rounded-full border-2 ${
                        selected
                          ? "border-primary bg-primary"
                          : "border-muted-foreground/40"
                      }`}
                    />
                    <span className="min-w-0 flex-1">
                      <span className="flex items-center gap-1.5">
                        <span className="text-sm font-medium">{a.name}</span>
                        <span className="rounded bg-muted px-1 py-0.5 font-mono text-[10px] text-muted-foreground">
                          {a.binary}
                        </span>
                      </span>
                      <span className="block truncate font-mono text-[10px] text-muted-foreground">
                        {a.version ?? "version unknown"} · {a.path}
                      </span>
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </div>

      <button
        onClick={() => onStart()}
        disabled={!agent}
        className="flex items-center gap-2 rounded-md bg-primary px-6 py-2.5 text-sm font-medium text-primary-foreground shadow-sm hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-50"
      >
        <Sparkles className="size-4" />
        {isRegen ? "Survey for new pages" : "Start planning"}
        <ArrowRight className="size-4" />
      </button>

      <p className="text-[11px] text-muted-foreground">
        Survey takes ~1 minute. Outline takes ~1 minute. You&apos;ll review before any pages are generated.
      </p>
    </div>
  );
}

function ErrorView({
  state,
  phaseAtError,
  onStartOver,
  onRepropose,
}: {
  state: OutlineStateSnapshot;
  phaseAtError: OutlinePhase | null;
  onStartOver: () => Promise<void>;
  onRepropose?: () => Promise<void>;
}) {
  return (
    <div className="mx-auto flex max-w-2xl flex-1 flex-col items-center justify-center gap-6 px-8 py-16 text-center">
      <div className="rounded-full bg-red-100 p-4 dark:bg-red-950">
        <AlertCircle className="size-8 text-red-600 dark:text-red-400" />
      </div>
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Outline run failed</h1>
        {phaseAtError && (
          <p className="mt-1 text-xs text-muted-foreground">
            during phase: <code className="font-mono">{phaseAtError}</code>
          </p>
        )}
        <p className="mt-3 text-sm text-red-700 dark:text-red-300">
          {state.errorMessage ?? "Unknown error"}
        </p>
      </div>
      <div className="flex gap-2">
        <button
          onClick={() => onStartOver()}
          className="rounded-md border border-border bg-background px-4 py-2 text-sm hover:bg-muted"
        >
          Start over
        </button>
        {onRepropose && (
          <button
            onClick={() => onRepropose()}
            className="flex items-center gap-1.5 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90"
          >
            <RefreshCw className="size-3.5" />
            Re-propose pages
          </button>
        )}
      </div>
    </div>
  );
}

function describePriorPhase(state: OutlineStateSnapshot): OutlinePhase | null {
  if (state.batch.length > 0) return "batching";
  if (state.draftPages.length > 0) return "outlining";
  if (state.surveyMarkdown) return "surveying";
  return null;
}
