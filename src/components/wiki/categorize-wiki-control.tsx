"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef } from "react";
import { AlertCircle, CheckCircle2, FolderTree, Loader2 } from "lucide-react";
import type {
  CategorizeRunResult,
  CategorizeRunSnapshot,
} from "@/lib/wiki/coverage/categorize-run-store";
import { createRunClient } from "@/lib/wiki/runtime/run-client";
import { isRunInFlight } from "@/lib/wiki/runtime/run-store";
import { AgentModelBadge } from "./agent-model-control";
import { useAgents } from "./use-agents";
import { useProcessRun } from "./use-process-run";

type CategorizeResult = CategorizeRunResult;

type CategorizeStart = { agentId: string; model?: string; effort?: string };

const client = createRunClient<CategorizeRunSnapshot, CategorizeStart>("/api/categorize");

type State =
  | { kind: "idle" }
  | { kind: "running" }
  | { kind: "error"; message: string }
  | { kind: "done"; result: CategorizeResult };

/**
 * The run lives on the server, so its snapshot — not this component's state —
 * decides what the button says. Navigating away and back re-reads it.
 */
function stateFromSnapshot(snapshot: CategorizeRunSnapshot): State {
  if (isRunInFlight(snapshot.phase)) return { kind: "running" };
  if (snapshot.phase === "complete" && snapshot.result) {
    return { kind: "done", result: snapshot.result };
  }
  if (snapshot.phase === "cancelled") return { kind: "idle" };
  return {
    kind: "error",
    message: snapshot.error ?? "The categorization run ended without a result.",
  };
}

export function CategorizeWikiControl({
  onApplied,
}: {
  /**
   * Called after a run that changed structure. `router.refresh()` alone only
   * re-renders server components — a client surface holding its own fetched
   * view of the forest (the Consolidate proposal) keeps showing pre-categorize
   * parents until it is told to re-read.
   */
  onApplied?: () => void;
} = {}) {
  const router = useRouter();
  const { agents, agentId, model, effort, loadError } = useAgents({
    profile: "maintenance",
  });
  const onAppliedRef = useRef(onApplied);
  useEffect(() => {
    onAppliedRef.current = onApplied;
  });

  // Lifecycle — reattachment, poll tolerance, eviction, terminal-once — is the
  // shared process-run client (COD-196). What is left here is the mapping:
  // which snapshot means which button, and what an applied pass must refresh.
  const process = useProcessRun<CategorizeRunSnapshot, CategorizeStart>({
    client,
    label: "categorization run",
    onTerminal: (snapshot) => {
      const next = stateFromSnapshot(snapshot);
      if (next.kind !== "done") return;
      router.refresh();
      // Only an applied pass moved anything; a skipped-small run changed nothing.
      if (next.result.status === "applied") onAppliedRef.current?.();
    },
  });

  const state: State = process.error
    ? { kind: "error", message: process.error }
    : process.starting
      ? { kind: "running" }
      : process.snapshot
        ? stateFromSnapshot(process.snapshot)
        : { kind: "idle" };

  const run = async () => {
    if (!agentId) return;
    await process.start({
      agentId,
      model: model || undefined,
      effort: effort || undefined,
    });
  };

  const disabled = agents === null || !agentId || state.kind === "running";

  return (
    <section
      aria-labelledby="categorize-wiki-heading"
      className="mb-6 rounded-lg border border-border bg-muted/20 px-4 py-4"
    >
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <FolderTree className="size-4 text-primary" aria-hidden="true" />
            <h2 id="categorize-wiki-heading" className="text-sm font-semibold">
              Categorize wiki
            </h2>
          </div>
          <p className="mt-1 text-xs leading-5 text-muted-foreground">
            Ask the configured Maintenance Agent to group top-level Pages into
            reader-facing Categories and update their parent links.
          </p>
          <div className="mt-3 flex flex-wrap items-center gap-2">
            {agents === null ? (
              <span className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
                <Loader2 className="size-3.5 animate-spin" /> Detecting Maintenance Agent...
              </span>
            ) : agentId ? (
              <AgentModelBadge
                agents={agents}
                agentId={agentId}
                model={model}
                effort={effort}
                prefix="Maintenance"
                framed={false}
              />
            ) : (
              <span className="text-[11px] text-amber-700 dark:text-amber-400">
                No configured Agent is available.
              </span>
            )}
            <Link
              href="/wiki/models"
              className="text-[11px] font-medium text-primary hover:underline"
            >
              Configure Model Setup
            </Link>
          </div>
          {loadError ? (
            <p className="mt-2 text-[11px] text-red-700 dark:text-red-300">
              {loadError}
            </p>
          ) : null}
        </div>

        <button
          type="button"
          onClick={() => void run()}
          disabled={disabled}
          className="inline-flex shrink-0 items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-50"
        >
          {state.kind === "running" ? (
            <Loader2 className="size-3.5 animate-spin" />
          ) : (
            <FolderTree className="size-3.5" />
          )}
          {state.kind === "running" ? "Categorizing..." : "Categorize wiki"}
        </button>
      </div>

      {state.kind === "running" ? (
        <p className="mt-3 flex items-center gap-2 border-t border-border pt-3 text-xs text-muted-foreground">
          <Loader2 className="size-3.5 animate-spin" />
          The Agent is grouping the current top-level Pages. This may take a
          moment; the structural changes will land on disk when it finishes.
        </p>
      ) : null}

      {state.kind === "error" ? (
        <p className="mt-3 flex items-start gap-2 border-t border-red-200 pt-3 text-xs text-red-800 dark:border-red-900 dark:text-red-200">
          <AlertCircle className="mt-0.5 size-3.5 shrink-0" />
          {state.message}
        </p>
      ) : null}

      {state.kind === "done" ? <CategorizeDone result={state.result} /> : null}
    </section>
  );
}

function CategorizeDone({ result }: { result: CategorizeResult }) {
  if (result.status === "skipped-small") {
    return (
      <p className="mt-3 flex items-start gap-2 border-t border-border pt-3 text-xs text-muted-foreground">
        <CheckCircle2 className="mt-0.5 size-3.5 shrink-0 text-emerald-600" />
        No changes needed: the wiki has only {result.pageCount} top-level Pages,
        below the categorization threshold.
      </p>
    );
  }

  return (
    <div className="mt-3 flex items-start gap-2 border-t border-emerald-200 pt-3 text-xs text-emerald-800 dark:border-emerald-900 dark:text-emerald-200">
      <CheckCircle2 className="mt-0.5 size-3.5 shrink-0" />
      <div>
        <p>
          Categories updated: {result.created.length} created, {result.reused.length} kept,
          {result.dissolved.length > 0 ? ` ${result.dissolved.length} removed.` : " none removed."}
        </p>
        <p className="mt-1 text-emerald-700/80 dark:text-emerald-300/80">
          Changes are on disk and uncommitted; review the diff. Refreshing the wiki now.
        </p>
      </div>
    </div>
  );
}
