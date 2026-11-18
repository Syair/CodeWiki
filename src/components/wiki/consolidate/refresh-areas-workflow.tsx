"use client";

import { useEffect, useRef, useState } from "react";
import { Loader2, AlertCircle, RefreshCw, Network } from "lucide-react";
import type { AreaRefreshStrategy } from "@/lib/wiki/consolidation/refresh-areas";
import type {
  AreaRefreshPreview,
  NamedNewArea,
} from "@/lib/wiki/consolidation/refresh-areas-service";
import {
  applyAreaRefreshRequest,
  previewAreaRefreshRequest,
} from "@/lib/wiki/consolidation/consolidate-client";
import type { AreaRefreshResult } from "@/lib/wiki/consolidation/consolidate-wire";
import { describeAgentSelection } from "@/lib/agents/selection-display";
import { useAgents } from "../use-agents";
import { StrategyCard } from "./refresh-areas-rows";
import { RefreshPreviewView } from "./refresh-areas-preview-view";
import { RefreshDone } from "./refresh-areas-done-view";
import { useRouter } from "@/components/wiki/project-link";

/**
 * Refresh Areas — the second workflow the Consolidation surface
 * presents (COD-202). Brings Area jurisdiction back in sync with the current
 * import graph: boundaries are computed mechanically, and the Maintenance
 * Agent is invoked only to name a genuinely new Area.
 *
 * This is an internal isolation, not a product split. Refresh Areas has no
 * entry point of its own — it is reached through the one gated structural
 * surface, and every write it proposes still passes that surface's review
 * gate. What it owns is its own state, strategy selection, preview-token
 * handling, and terminal result; requests go through `consolidate-client`, and
 * Standard Consolidation's state machine is not in scope here and is not
 * imported.
 */

type RefreshState =
  | { kind: "idle" }
  | { kind: "loading" }
  | { kind: "error"; message: string }
  | { kind: "preview"; preview: AreaRefreshPreview }
  | { kind: "applying" }
  | { kind: "done"; result: AreaRefreshResult };

function toggled(values: Set<string>, key: string): Set<string> {
  const next = new Set(values);
  if (next.has(key)) next.delete(key);
  else next.add(key);
  return next;
}

export function RefreshAreasView() {
  const router = useRouter();
  const { agents, selection, canRun, unavailableReason } = useAgents({
    profile: "maintenance",
  });
  const [strategy, setStrategy] = useState<AreaRefreshStrategy>("assign");
  const [state, setState] = useState<RefreshState>({ kind: "idle" });
  const [selectedAssignments, setSelectedAssignments] = useState<Set<string>>(
    new Set(),
  );
  const [selectedNewAreas, setSelectedNewAreas] = useState<Set<string>>(
    new Set(),
  );
  const [names, setNames] = useState<NamedNewArea[]>([]);
  const requestVersionRef = useRef(0);

  useEffect(() => {
    return () => {
      // Ignore a response that settles after this workflow unmounts.
      requestVersionRef.current += 1;
    };
  }, []);

  const chooseStrategy = (next: AreaRefreshStrategy) => {
    if (state.kind === "loading" || state.kind === "applying") return;
    requestVersionRef.current += 1;
    setStrategy(next);
    setState({ kind: "idle" });
    setSelectedAssignments(new Set());
    setSelectedNewAreas(new Set());
    setNames([]);
  };

  const preview = async () => {
    const version = ++requestVersionRef.current;
    setState({ kind: "loading" });
    const parsed = await previewAreaRefreshRequest({
      strategy,
      agent: canRun ? selection : null,
    });
    if (version !== requestVersionRef.current) return;
    if (!parsed.ok) {
      setState({ kind: "error", message: parsed.error });
      return;
    }
    const next = parsed.data.preview;
    setSelectedAssignments(
      new Set(next.assignments.map((assignment) => assignment.path)),
    );
    setSelectedNewAreas(new Set(next.newAreas.map((area) => area.key)));
    setNames(next.namedNewAreas);
    setState({ kind: "preview", preview: next });
  };

  const apply = async (proposal: AreaRefreshPreview) => {
    const version = ++requestVersionRef.current;
    const requestedStrategy = strategy;
    // Recluster is one dependent partition, so it commits every named Area;
    // assign commits only the ones the reviewer ticked.
    const selectedNames =
      requestedStrategy === "recluster"
        ? [...names]
        : names.filter((area) => selectedNewAreas.has(area.key));
    setState({ kind: "applying" });
    const parsed = await applyAreaRefreshRequest({
      strategy: requestedStrategy,
      token: proposal.token,
      names: selectedNames,
      selectedAssignments: [...selectedAssignments],
      selectedNewAreas: [...selectedNewAreas],
    });
    if (version !== requestVersionRef.current) return;
    if (!parsed.ok) {
      setState({ kind: "error", message: parsed.error });
      return;
    }
    setState({ kind: "done", result: parsed.data.result });
    router.refresh();
  };

  const busy = state.kind === "loading" || state.kind === "applying";

  return (
    <div className="mx-auto w-full max-w-4xl px-8 pb-24 pt-10">
      <div className="mb-1 flex items-center gap-2">
        <RefreshCw className="size-5 text-primary" />
        <h1 className="text-2xl font-semibold tracking-tight">Refresh Areas</h1>
      </div>
      <p className="max-w-3xl text-sm leading-6 text-muted-foreground">
        Bring Area jurisdiction back in sync with the current import graph.
        Boundaries are computed mechanically; the Maintenance Agent only names
        genuinely new Areas. Nothing is written until you review and apply.
      </p>

      <div className="mt-6 grid gap-3 sm:grid-cols-2">
        <StrategyCard
          active={strategy === "assign"}
          disabled={busy}
          icon={RefreshCw}
          title="Assign new files"
          description="Keep every existing Area boundary and attach Unmapped files by strongest import weight. Recommended."
          onClick={() => chooseStrategy("assign")}
        />
        <StrategyCard
          active={strategy === "recluster"}
          disabled={busy}
          icon={Network}
          title="Re-cluster everything"
          description="Re-run Louvain over the full codebase. Can split, merge, create, or dissolve Areas; applies as one structural change."
          onClick={() => chooseStrategy("recluster")}
        />
      </div>

      <div className="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-muted/20 px-4 py-3">
        <div className="text-xs text-muted-foreground">
          {agents === null
            ? "Detecting the Maintenance Agent..."
            : canRun
              ? `New Area naming: ${describeAgentSelection(agents, selection.agentId, selection.model, selection.effort).summary}`
              : `${unavailableReason} Mechanical previews work unless a new Area needs a name.`}
        </div>
        <button
          type="button"
          onClick={() => void preview()}
          disabled={busy}
          className="inline-flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
        >
          {state.kind === "loading" ? (
            <Loader2 className="size-3.5 animate-spin" />
          ) : (
            <RefreshCw className="size-3.5" />
          )}
          Build preview
        </button>
      </div>

      {state.kind === "idle" && (
        <p className="mt-8 text-sm text-muted-foreground">
          Choose a strategy, then build the current partition delta.
        </p>
      )}
      {state.kind === "loading" && (
        <div className="mt-8 flex items-center gap-2 text-sm text-muted-foreground">
          <Loader2 className="size-4 animate-spin" />
          Reading the import graph and matching Areas...
        </div>
      )}
      {state.kind === "applying" && (
        <div className="mt-8 flex items-center gap-2 text-sm text-muted-foreground">
          <Loader2 className="size-4 animate-spin" />
          Applying the structural change. This step cannot be cancelled.
        </div>
      )}
      {state.kind === "error" && (
        <div className="mt-6 flex items-start gap-2 rounded-md border border-red-300 bg-red-50 px-4 py-3 text-sm text-red-800 dark:border-red-900 dark:bg-red-950/40 dark:text-red-200">
          <AlertCircle className="mt-0.5 size-4 shrink-0" />
          <span>{state.message}</span>
        </div>
      )}
      {state.kind === "preview" && (
        <RefreshPreviewView
          preview={state.preview}
          selectedAssignments={selectedAssignments}
          selectedNewAreas={selectedNewAreas}
          names={names}
          onToggleAssignment={(path) =>
            setSelectedAssignments((current) => toggled(current, path))
          }
          onToggleNewArea={(key) =>
            setSelectedNewAreas((current) => toggled(current, key))
          }
          onChangeName={(key, patch) =>
            setNames((current) =>
              current.map((area) =>
                area.key === key ? { ...area, ...patch } : area,
              ),
            )
          }
          onApply={() => void apply(state.preview)}
        />
      )}
      {state.kind === "done" && (
        <RefreshDone
          result={state.result}
          onCoverage={() => router.push("/wiki/coverage")}
        />
      )}
    </div>
  );
}
