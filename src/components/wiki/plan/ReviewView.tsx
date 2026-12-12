"use client";

import { useEffect, useMemo, useReducer, useRef } from "react";
import { tabCheckout } from "@/lib/http/project-header";
import type { PageType } from "@/lib/wiki/page/schema";
import { isScoutPlan, type PlanningDecisionReason } from "@/lib/wiki/planning/planning-contract";
import {
  estimatePlanImpact,
  proposalTargetHits,
} from "@/lib/wiki/planning/coverage-estimate";
import type { AgentChoice } from "../use-agents";
import type {
  PlanningDecisionAction,
  PlanningEditAction,
} from "@/lib/wiki/planning/planning-client";
import { draftChanges, restoreReview, reviewReducer } from "./review-state";
import { ReviewTree } from "./ReviewTree";
import { ReviewActionBar } from "./ReviewActionBar";
import { ReviewPageEditor } from "./ReviewPageEditor";
import type { DraftPage, OutlineStateSnapshot } from "@/lib/wiki/planning/outline-state";
import { PAGE_TYPE_ORDER } from "../vocab";

type Props = {
  state: OutlineStateSnapshot;
  updatedReview: OutlineStateSnapshot | null;
  acceptReview: () => void;
  /** The Planning Agent. */
  choice: AgentChoice;
  writing?: AgentChoice;
  onEdit: (action: PlanningEditAction) => Promise<boolean>;
  onDecide: (action: PlanningDecisionAction) => Promise<boolean>;
  onApprove: (pageIds: string[]) => Promise<void>;
  onRepropose: () => Promise<void>;
  onCancel: () => Promise<void>;
};

export function ReviewView({
  state,
  updatedReview,
  acceptReview,
  choice,
  writing,
  onEdit,
  onDecide,
  onApprove,
  onRepropose,
  onCancel,
}: Props) {
  // Track the user's explicit row pick. Derive the actually-shown selection
  // from this + the current draftPages so add/delete/re-propose don't need
  // to re-sync via effect (default lands on the first available row).
  const storageKey = `codewiki.review.${tabCheckout() ?? state.projectPath}`;
  const revision = state.reviewRevision;
  const [review, dispatch] = useReducer(reviewReducer, { key: storageKey, revision }, restoreReview);
  const saving = useRef(false);
  const blocked = Boolean(updatedReview) || !revision;
  const setSelectedId = (id: string) => {
    if (!review.editing && !saving.current) dispatch({ type: "select", id });
  };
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

  useEffect(() => {
    if (!revision) return;
    try {
      sessionStorage.setItem(storageKey, JSON.stringify({ revision, excluded: [...deselected] }));
    } catch { /* Keep reviewing in memory if storage is disabled. */ }
  }, [storageKey, revision, deselected]);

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
  // Read off the tagged Planning Scope: the Scout plans are the scopes
  // launched from Coverage, and both carry the frozen snapshot and the batch
  // breadth.
  const coverageScope = isScoutPlan(state.scope) ? state.scope.coverage : undefined;
  const planBatchInfo = isScoutPlan(state.scope) ? state.scope.batch : undefined;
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

  // Every edit and decision goes through the session, which applies the
  // snapshot the route answers with and shows a refusal in the shell's banner.
  // A blur and the following click can run before React paints a disabled
  // button. The ref serializes the two synchronously, including type changes.
  const save = async (send: () => Promise<boolean>) => {
    if (saving.current || busy || blocked) return false;
    saving.current = true;
    dispatch({ type: "set-busy", value: true });
    try {
      return await send();
    } finally {
      saving.current = false;
      dispatch({ type: "set-busy", value: false });
    }
  };
  const editApi = (action: PlanningEditAction) => save(() => onEdit(action));
  const decisionApi = (action: PlanningDecisionAction) => save(() => onDecide(action));

  const rememberDecision = async (
    page: DraftPage,
    reason: PlanningDecisionReason,
    existingPageId?: string,
  ) => {
    const saved = await decisionApi({
      op: "hide",
      pageId: page.id,
      reason,
      ...(existingPageId ? { matchedPageId: existingPageId } : {}),
    });
    if (saved) dispatch({ type: "change-match", value: "" });
  };

  const commitEdit = async () => {
    if (!selected || !editing || saving.current || blocked) return;
    const value = editing === "title" ? editDraft.trim() : editDraft;
    if (editing === "title" && !value) return;
    const action: PlanningEditAction = editing === "title"
      ? { op: "rename", id: selected.id, title: value }
      : { op: "update", id: selected.id, [editing]: value };
    if (value === selected[editing] || await editApi(action)) dispatch({ type: "finish-edit" });
  };

  const deletePage = async (id: string) => {
    await editApi({ op: "delete", id });
  };

  const addPage = async () => {
    if (!newConcept.trim()) return;
    const added = await editApi({
      op: "add",
      title: newConcept.trim(),
      type: "flow",
      topic: newConcept.trim(),
      purpose: "(User-requested concept — the agent will discover this page's references during generation.)",
    });
    if (added) dispatch({ type: "change-new-concept", value: "" });
  };

  const handleApprove = async () => {
    if (busy || blocked || saving.current || editing || newConcept.trim()) return;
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
      {/* Regen banner */}
      {isRegen && (
        <div className="border-b border-border bg-indigo-50/50 px-6 py-2 text-xs text-indigo-900 dark:bg-indigo-950/30 dark:text-indigo-100">
          Reviewing <strong>{state.draftPages.length} new pages</strong>. Your{" "}
          <strong>{state.existingPages.length} existing pages</strong> remain unchanged.
        </div>
      )}

      {updatedReview && (
        <div role="alert" className="max-h-48 overflow-y-auto border-b border-amber-500/40 bg-amber-500/5 px-6 py-3 text-sm">
          <p>Drafts changed while you were reviewing. No Pages were queued by this action.</p>
          <ul className="my-2 list-inside list-disc">
            {draftChanges(state.draftPages, updatedReview.draftPages).map((line, i) => <li key={i}>{line}</li>)}
          </ul>
          {editing && <p className="mb-2 select-text">Unsaved {editing} to copy before switching — {editDraft}</p>}
          <button type="button" onClick={acceptReview} disabled={busy} className="font-medium underline">Review updated drafts</button>
        </div>
      )}
      {editing && !updatedReview && (
        <p role="status" className="border-b border-border px-6 py-2 text-xs">
          {busy ? "Saving changes…" : editing === "title" && !editDraft.trim()
            ? "Enter a title or press Escape to discard this edit."
            : "Finish the edit before approving. Leave the field to save or press Escape to discard."}
        </p>
      )}
      <div className="flex min-h-0 flex-1" inert={busy || blocked}>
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
            choice={choice}
            writing={writing}
            singleFeature={state.scope?.kind === "feature"}
            busy={busy}
            approvalBlocked={blocked || Boolean(editing || newConcept.trim())}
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
            commitTitleEdit: commitEdit,
            commitPurposeEdit: commitEdit,
            commitTopicEdit: commitEdit,
          }}
        />

      </div>
    </div>
  );
}
