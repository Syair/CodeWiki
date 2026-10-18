"use client";

import { useMemo, useReducer } from "react";
import type { PageType } from "@/lib/wiki/page/schema";
import type { OutlineStateSnapshot, DraftPage } from "./types";
import { PAGE_TYPE_ORDER } from "./types";
import {
  estimatePlanImpact,
  proposalTargetHits,
} from "@/lib/wiki/coverage/coverage-estimate";
import type { Agent } from "../use-agents";
import { readActionResponse } from "@/lib/http/action-result";
import { INITIAL_REVIEW_STATE, reviewReducer } from "./review-state";
import { ReviewTree } from "./ReviewTree";
import { ReviewActionBar } from "./ReviewActionBar";
import { ReviewPageEditor } from "./ReviewPageEditor";

type Props = {
  state: OutlineStateSnapshot;
  agent: Agent | null;
  onMutated: () => void;
  onApprove: (pageIds: string[]) => Promise<void>;
  onRepropose: () => Promise<void>;
  onCancel: () => Promise<void>;
};

export function ReviewView({
  state,
  agent,
  onMutated,
  onApprove,
  onRepropose,
  onCancel,
}: Props) {
  // Track the user's explicit row pick. Derive the actually-shown selection
  // from this + the current draftPages so add/delete/re-propose don't need
  // to re-sync via effect (default lands on the first available row).
  const [review, dispatch] = useReducer(reviewReducer, INITIAL_REVIEW_STATE);
  const setSelectedId = (id: string) => dispatch({ type: "select", id });
  // Pages the user has opted *out* of generating. Pages absent from this set
  // default to selected, so new add/re-propose entries are kept by default
  // without us re-syncing on every draftPages mutation.
  const {
    pickedId,
    deselected,
    collapsed,
    editing,
    editDraft,
    newConcept,
    matchedPageId,
    busy,
  } = review;

  const selectedId =
    pickedId && state.draftPages.some((p) => p.id === pickedId)
      ? pickedId
      : (state.draftPages[0]?.id ?? "");
  const selected = state.draftPages.find((p) => p.id === selectedId);

  const grouped = useMemo(() => {
    const map = new Map<PageType, DraftPage[]>();
    PAGE_TYPE_ORDER.forEach((t) => map.set(t, []));
    state.draftPages.forEach((p) => map.get(p.type)!.push(p));
    return map;
  }, [state.draftPages]);

  const counts = useMemo(() => {
    let keep = 0;
    for (const p of state.draftPages) if (!deselected.has(p.id)) keep++;
    return {
      keep,
      total: state.draftPages.length,
      deselected: state.draftPages.length - keep,
    };
  }, [state.draftPages, deselected]);

  // Estimated Coverage impact (COD-72) — only for runs launched from Coverage.
  // Recomputes as the kept selection / drafts change, so the reviewer sees the
  // effect of checking, unchecking, deleting, or editing a proposal live.
  // Read off the tagged Planning Scope: `batch` and `area` are the two scopes
  // launched from Coverage, and both carry the frozen snapshot and the batch
  // breadth. Written as two narrowing ternaries because a shared boolean alias
  // does not narrow an optional property path.
  const coverageScope =
    state.scope?.kind === "batch" || state.scope?.kind === "area"
      ? state.scope.coverage
      : undefined;
  const planBatchInfo =
    state.scope?.kind === "batch" || state.scope?.kind === "area"
      ? state.scope.batch
      : undefined;
  const keptIds = useMemo(
    () =>
      new Set(
        state.draftPages.filter((p) => !deselected.has(p.id)).map((p) => p.id),
      ),
    [state.draftPages, deselected],
  );
  const impact = useMemo(
    () =>
      coverageScope
        ? estimatePlanImpact(
            state.draftPages,
            keptIds,
            coverageScope.targetFiles,
            planBatchInfo?.targetAreas,
          )
        : null,
    [coverageScope, state.draftPages, keptIds, planBatchInfo],
  );
  const targetSet = useMemo(
    () => new Set(coverageScope?.targetFiles ?? []),
    [coverageScope],
  );
  // Per-proposal target-hit counts for the tree badges.
  const hitCounts = useMemo(() => {
    const m = new Map<string, number>();
    if (coverageScope) {
      for (const p of state.draftPages) {
        m.set(
          p.id,
          proposalTargetHits(
            p.candidate_references,
            coverageScope.targetFiles,
            p.evidence?.targetFiles,
          ).length,
        );
      }
    }
    return m;
  }, [coverageScope, state.draftPages]);
  const selectedHits =
    coverageScope && selected
      ? proposalTargetHits(
          selected.candidate_references,
          coverageScope.targetFiles,
          selected.evidence?.targetFiles,
        )
      : [];

  const toggleGroup = (t: PageType) => {
    dispatch({ type: "toggle-group", pageType: t });
  };

  const toggleSelection = (id: string) => {
    dispatch({ type: "toggle-page", id });
  };

  const editApi = async (body: object) => {
    const res = await fetch("/api/outline/edit", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const result = await readActionResponse(res);
    if (!result.ok) throw new Error(result.error);
    onMutated();
  };

  const decisionApi = async (body: object) => {
    const res = await fetch("/api/outline/decision", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const result = await readActionResponse(res);
    if (!result.ok) throw new Error(result.error);
    onMutated();
  };

  const rememberDecision = async (
    page: DraftPage,
    reason: "duplicate" | "defer" | "not-useful",
    existingPageId?: string,
  ) => {
    try {
      await decisionApi({
        op: "hide",
        pageId: page.id,
        reason,
        matchedPageId: existingPageId,
      });
      dispatch({ type: "change-match", value: "" });
    } catch (error) {
      console.error(error);
    }
  };

  const commitTitleEdit = async () => {
    if (!selected) return;
    dispatch({ type: "finish-edit" });
    if (!editDraft.trim() || editDraft.trim() === selected.title) return;
    try {
      await editApi({ op: "rename", id: selected.id, title: editDraft.trim() });
    } catch (err) {
      console.error(err);
    }
  };

  const commitPurposeEdit = async () => {
    if (!selected) return;
    dispatch({ type: "finish-edit" });
    if (editDraft === selected.purpose) return;
    try {
      await editApi({ op: "update", id: selected.id, purpose: editDraft });
    } catch (err) {
      console.error(err);
    }
  };

  const commitTopicEdit = async () => {
    if (!selected) return;
    dispatch({ type: "finish-edit" });
    if (editDraft === selected.topic) return;
    try {
      await editApi({ op: "update", id: selected.id, topic: editDraft });
    } catch (err) {
      console.error(err);
    }
  };

  const deletePage = async (id: string) => {
    try {
      await editApi({ op: "delete", id });
    } catch (err) {
      console.error(err);
    }
  };

  const addPage = async () => {
    if (!newConcept.trim()) return;
    try {
      await editApi({
        op: "add",
        title: newConcept.trim(),
        type: "flow",
        topic: newConcept.trim(),
        purpose: "(User-requested concept — the agent will discover this page's references during generation.)",
      });
      dispatch({ type: "change-new-concept", value: "" });
    } catch (err) {
      console.error(err);
    }
  };

  const handleApprove = async () => {
    if (busy) return;
    const ids = state.draftPages.filter((p) => !deselected.has(p.id)).map((p) => p.id);
    if (ids.length === 0) return;
    dispatch({ type: "set-busy", value: true });
    try {
      await onApprove(ids);
    } finally {
      dispatch({ type: "set-busy", value: false });
    }
  };

  const handleRepropose = async () => {
    if (busy) return;
    dispatch({ type: "set-busy", value: true });
    try {
      await onRepropose();
    } finally {
      dispatch({ type: "set-busy", value: false });
    }
  };

  const handleCancel = async () => {
    if (busy) return;
    if (!confirm("Discard the proposed pages and return to idle?")) return;
    dispatch({ type: "set-busy", value: true });
    try {
      await onCancel();
    } finally {
      dispatch({ type: "set-busy", value: false });
    }
  };

  const isRegen = state.existingPages.length > 0;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* Regen banner per ADR-0011 */}
      {isRegen && (
        <div className="border-b border-border bg-indigo-50/50 px-6 py-2 text-xs text-indigo-900 dark:bg-indigo-950/30 dark:text-indigo-100">
          Reviewing <strong>{state.draftPages.length} new pages</strong>. Your{" "}
          <strong>{state.existingPages.length} existing pages</strong> remain unchanged.
        </div>
      )}

      <div className="flex min-h-0 flex-1">
        {/* Left pane: proposal list and action Modules */}
        <aside className="flex w-80 shrink-0 flex-col border-r border-border bg-muted/20">
          <ReviewTree
            grouped={grouped}
            selectedId={selectedId}
            deselected={deselected}
            collapsed={collapsed}
            showCoverage={Boolean(coverageScope)}
            hitCounts={hitCounts}
            onSelect={setSelectedId}
            onTogglePage={toggleSelection}
            onToggleGroup={toggleGroup}
          />
          <ReviewActionBar
            agent={agent}
            busy={busy}
            keepCount={counts.keep}
            newConcept={newConcept}
            impact={impact}
            batch={planBatchInfo}
            decisions={state.planningDecisions}
            onChangeNewConcept={(value) =>
              dispatch({ type: "change-new-concept", value })
            }
            onAddPage={() => void addPage()}
            onRepropose={() => void handleRepropose()}
            onCancel={() => void handleCancel()}
            onApprove={() => void handleApprove()}
            onDecision={(body) => void decisionApi(body)}
          />
        </aside>

        <ReviewPageEditor
          state={state}
          selected={selected}
          showCoverage={Boolean(coverageScope)}
          selectedHits={selectedHits}
          targetSet={targetSet}
          editing={editing}
          editDraft={editDraft}
          matchedPageId={matchedPageId}
          actions={{
            dispatch,
            editApi,
            deletePage,
            rememberDecision,
            commitTitleEdit,
            commitPurposeEdit,
            commitTopicEdit,
          }}
        />

      </div>
    </div>
  );
}
