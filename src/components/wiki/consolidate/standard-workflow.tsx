"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Combine, Loader2, AlertCircle, RefreshCw } from "lucide-react";
import type { CandidateVerdict } from "@/lib/wiki/consolidation/consolidate-judge";
import {
  applyConsolidationOps,
  judgeConsolidationProposal,
  markConsolidated,
  readConsolidation,
} from "@/lib/wiki/consolidation/consolidate-client";
import type { ConsolidationApplyResult } from "@/lib/wiki/consolidation/consolidate-wire";
import { CategorizeWikiControl } from "../categorize-wiki-control";
import { consolidateUrl } from "@/lib/wiki/page/page-url";
import { useAgents } from "../use-agents";
import {
  defaultSelection,
  selectedOps,
  verdictKey,
  type Data,
  type JudgeState,
} from "./standard-proposal";
import { LoadedView } from "./standard-rows";
import { DoneView, JudgeBar } from "./standard-terminal";
import { Link, useRouter } from "@/components/wiki/project-link";
import { PROJECT_HOME_URL } from "@/lib/wiki/page/page-url";

/**
 * Standard Consolidation — one of the two workflows the
 * Consolidation surface presents (COD-202). Shows the heuristic's proposal —
 * merge and re-parent candidates — and lets the user approve a subset before
 * anything is written. The optional judge pass sends the candidates (titles,
 * purposes, and Category shelves only) to the Maintenance Agent for a semantic
 * verdict: flagged rows stay listed but are unchecked and carry the objection.
 * Cross-Category moves render a shelf-transition warning so a reviewer can't
 * rubber-stamp a page off its shelf. Applies are NOT auto-committed: the page
 * reminds the user that git is the undo.
 *
 * This Module owns its own state, selection, and terminal result; the requests
 * belong to `consolidate-client` and the views to its sibling files. It knows
 * nothing about Refresh Areas beyond the link that offers it — the two
 * workflows share a route and a review gate, not a state machine.
 */

type WorkflowState =
  | { kind: "loading" }
  | { kind: "error"; message: string }
  | { kind: "loaded"; data: Data }
  | { kind: "applying" }
  | { kind: "done"; result: ConsolidationApplyResult };

export function StandardConsolidateView() {
  const router = useRouter();
  const [state, setState] = useState<WorkflowState>({ kind: "loading" });
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const choice = useAgents({ profile: "maintenance" });
  const { selection } = choice;
  const [judge, setJudge] = useState<JudgeState>({ kind: "idle" });
  const judgeController = useRef<AbortController | null>(null);
  const cancelJudge = useCallback(() => {
    judgeController.current?.abort();
    judgeController.current = null;
    setJudge({ kind: "idle" });
  }, []);

  const load = useCallback(async () => {
    cancelJudge();
    const result = await readConsolidation({ fresh: true });
    if (!result.ok) {
      setState({ kind: "error", message: result.error });
      return;
    }
    setState({ kind: "loaded", data: result.data });
    setSelected(defaultSelection(result.data));
    // Verdicts are per-proposal; a reloaded proposal starts unjudged.
    setJudge({ kind: "idle" });
  }, [cancelJudge]);

  const runJudge = useCallback(async () => {
    judgeController.current?.abort();
    const controller = new AbortController();
    judgeController.current = controller;
    setJudge({ kind: "running" });
    const result = await judgeConsolidationProposal(selection, controller.signal);
    if (controller.signal.aborted) return;
    judgeController.current = null;
    if (!result.ok) {
      setJudge({ kind: "error", message: result.error });
      return;
    }
    const verdicts = new Map<string, CandidateVerdict>(
      result.data.verdicts.map((v) => [verdictKey(v), v]),
    );
    setJudge({ kind: "done", verdicts, decision: result.data.decision });
    // A flag never removes a row — it only keeps the flagged candidate out
    // of the pre-checked set a reviewer bulk-applies.
    setSelected((s) => new Set([...s].filter((k) => verdicts.get(k)?.verdict !== "flag")));
  }, [selection]);

  useEffect(() => {
    let active = true;
    void readConsolidation().then((result) => {
      if (!active) return;
      if (!result.ok) {
        setState({ kind: "error", message: result.error });
        return;
      }
      setState({ kind: "loaded", data: result.data });
      setSelected(defaultSelection(result.data));
    });
    return () => {
      active = false;
      judgeController.current?.abort();
    };
  }, []);

  const toggle = (key: string) =>
    setSelected((s) => {
      const n = new Set(s);
      if (n.has(key)) n.delete(key);
      else n.add(key);
      return n;
    });

  const apply = async (data: Data) => {
    cancelJudge();
    const ops = selectedOps(data, selected);
    setState({ kind: "applying" });
    const result = await applyConsolidationOps(ops);
    if (!result.ok) {
      setState({ kind: "error", message: result.error });
      return;
    }
    setState({ kind: "done", result: result.data });
    router.refresh();
  };

  const dismiss = async () => {
    cancelJudge();
    setState({ kind: "applying" });
    const result = await markConsolidated();
    // A dismiss that never reached the server leaves the proposal standing;
    // re-reading is the honest recovery, not a navigation away from it.
    if (!result.ok) {
      await load();
      return;
    }
    router.push(PROJECT_HOME_URL);
    router.refresh();
  };

  return (
    <div className="mx-auto w-full max-w-3xl px-8 pb-24 pt-10">
      <div className="mb-1 flex items-center gap-2">
        <Combine className="size-5 text-primary" />
        <h1 className="text-2xl font-semibold tracking-tight">Consolidate</h1>
      </div>
      <p className="mb-6 text-sm text-muted-foreground">
        Merge duplicate pages and re-file unparented or mis-filed content pages. Nothing is written
        until you apply, and applied changes land on disk uncommitted —{" "}
        <strong>git is your undo</strong>.
      </p>

      <div className="mb-6 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-muted/20 px-4 py-3">
        <div>
          <p className="text-sm font-medium">Area structure</p>
          <p className="mt-0.5 text-xs text-muted-foreground">
            Reassign files or re-cluster existing Areas, even when there are no
            Unmapped files.
          </p>
        </div>
        <Link
          href={consolidateUrl("refresh-areas")}
          className="inline-flex shrink-0 items-center gap-1.5 rounded-md border border-border bg-background px-3 py-1.5 text-xs font-medium shadow-sm hover:bg-muted"
        >
          <RefreshCw className="size-3.5" />
          Refresh Areas
        </Link>
      </div>

      {/* Categorizing re-parents top-level Pages, which is exactly the input
          the proposal below is derived from — and it also
          changes which moves are *legal* for those Pages (a direct Category
          child may only descend within its own shelf). Re-read rather than
          leave a proposal on screen that the wiki no longer supports. */}
      <CategorizeWikiControl onApplied={() => void load()} />

      {state.kind === "loading" && (
        <div className="flex items-center gap-2 py-12 text-sm text-muted-foreground">
          <Loader2 className="size-4 animate-spin" /> Analyzing the wiki…
        </div>
      )}

      {state.kind === "error" && (
        <div className="flex items-start gap-2 rounded-md border border-red-300 bg-red-50 px-4 py-3 text-sm text-red-800 dark:border-red-900 dark:bg-red-950/40 dark:text-red-200">
          <AlertCircle className="mt-0.5 size-4 shrink-0" /> {state.message}
        </div>
      )}

      {state.kind === "applying" && (
        <div className="flex items-center gap-2 py-12 text-sm text-muted-foreground">
          <Loader2 className="size-4 animate-spin" /> Applying…
        </div>
      )}

      {state.kind === "done" && <DoneView result={state.result} onBack={() => router.push(PROJECT_HOME_URL)} />}

      {state.kind === "loaded" && (
        <LoadedView
          data={state.data}
          selected={selected}
          verdicts={judge.kind === "done" ? judge.verdicts : null}
          judgeBar={
            <JudgeBar
              judge={judge}
              decisionReview={state.data.decisionReview}
              choice={choice}
              onRun={() => void runJudge()}
              onCancel={cancelJudge}
            />
          }
          onToggle={toggle}
          onApply={() => apply(state.data)}
          onDismiss={dismiss}
        />
      )}
    </div>
  );
}
