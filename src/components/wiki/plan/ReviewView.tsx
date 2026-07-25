"use client";

import { useMemo, useState } from "react";
import {
  Check,
  ChevronDown,
  ChevronRight,
  FileCode2,
  FileText,
  Hash,
  MoreHorizontal,
  Pencil,
  Plus,
  Trash2,
  Sparkles,
  Loader2,
  RefreshCw,
  AlertTriangle,
} from "lucide-react";
import type { PageType } from "@/lib/wiki/schema";
import type { OutlineStateSnapshot, DraftPage } from "./types";
import { formatReference, PAGE_TYPE_ORDER } from "./types";
import {
  estimatePlanImpact,
  proposalTargetHits,
} from "@/lib/wiki/coverage-estimate";
import type { Agent } from "../use-agents";
import { PAGE_TYPE_LABEL } from "../vocab";
import { readActionResponse } from "@/lib/http/action-result";
import { SurveyView } from "./SurveyView";

const GROUP_DOT: Record<PageType, string> = {
  flow: "bg-indigo-500",
  overview: "bg-emerald-500",
  module: "bg-slate-500",
  glossary: "bg-amber-500",
};

const GROUP_ACCENT: Record<PageType, string> = {
  flow: "text-indigo-700 dark:text-indigo-300",
  overview: "text-emerald-700 dark:text-emerald-300",
  module: "text-slate-700 dark:text-slate-300",
  glossary: "text-amber-700 dark:text-amber-300",
};

const TYPE_BADGE: Record<PageType, string> = {
  flow: "bg-indigo-50 text-indigo-900 ring-1 ring-indigo-200 dark:bg-indigo-950 dark:text-indigo-100 dark:ring-indigo-800",
  overview:
    "bg-emerald-50 text-emerald-900 ring-1 ring-emerald-200 dark:bg-emerald-950 dark:text-emerald-100 dark:ring-emerald-800",
  module:
    "bg-slate-100 text-slate-800 ring-1 ring-slate-200 dark:bg-slate-800 dark:text-slate-200 dark:ring-slate-700",
  glossary:
    "bg-amber-50 text-amber-900 ring-1 ring-amber-200 dark:bg-amber-950 dark:text-amber-100 dark:ring-amber-800",
};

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
  const [pickedId, setPickedId] = useState<string | null>(null);
  const setSelectedId = setPickedId;
  // Pages the user has opted *out* of generating. Pages absent from this set
  // default to selected, so new add/re-propose entries are kept by default
  // without us re-syncing on every draftPages mutation.
  const [deselected, setDeselected] = useState<Set<string>>(new Set());
  const [collapsed, setCollapsed] = useState<Set<PageType>>(new Set());
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState("");
  const [editingPurpose, setEditingPurpose] = useState(false);
  const [purposeDraft, setPurposeDraft] = useState("");
  const [editingTopic, setEditingTopic] = useState(false);
  const [topicDraft, setTopicDraft] = useState("");
  const [newConcept, setNewConcept] = useState("");
  const [matchedPageId, setMatchedPageId] = useState("");
  const [busy, setBusy] = useState(false);

  const selectedId =
    pickedId && state.draftPages.some((p) => p.id === pickedId)
      ? pickedId
      : (state.draftPages[0]?.id ?? "");
  const selected = state.draftPages.find((p) => p.id === selectedId);
  const isKept = (id: string) => !deselected.has(id);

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
    setCollapsed((s) => {
      const n = new Set(s);
      if (n.has(t)) n.delete(t);
      else n.add(t);
      return n;
    });
  };

  const toggleSelection = (id: string) => {
    setDeselected((s) => {
      const n = new Set(s);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });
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
      setMatchedPageId("");
    } catch (error) {
      console.error(error);
    }
  };

  const commitTitleEdit = async () => {
    if (!selected) return;
    setEditingTitle(false);
    if (!titleDraft.trim() || titleDraft.trim() === selected.title) return;
    try {
      await editApi({ op: "rename", id: selected.id, title: titleDraft.trim() });
    } catch (err) {
      console.error(err);
    }
  };

  const commitPurposeEdit = async () => {
    if (!selected) return;
    setEditingPurpose(false);
    if (purposeDraft === selected.purpose) return;
    try {
      await editApi({ op: "update", id: selected.id, purpose: purposeDraft });
    } catch (err) {
      console.error(err);
    }
  };

  const commitTopicEdit = async () => {
    if (!selected) return;
    setEditingTopic(false);
    if (topicDraft === selected.topic) return;
    try {
      await editApi({ op: "update", id: selected.id, topic: topicDraft });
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
      setNewConcept("");
    } catch (err) {
      console.error(err);
    }
  };

  const handleApprove = async () => {
    if (busy) return;
    const ids = state.draftPages.filter((p) => !deselected.has(p.id)).map((p) => p.id);
    if (ids.length === 0) return;
    setBusy(true);
    try {
      await onApprove(ids);
    } finally {
      setBusy(false);
    }
  };

  const handleRepropose = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await onRepropose();
    } finally {
      setBusy(false);
    }
  };

  const handleCancel = async () => {
    if (busy) return;
    if (!confirm("Discard the proposed pages and return to idle?")) return;
    setBusy(true);
    try {
      await onCancel();
    } finally {
      setBusy(false);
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
        {/* Left pane: draft tree */}
        <aside className="flex w-80 shrink-0 flex-col border-r border-border bg-muted/20">
          <div className="flex-1 overflow-y-auto px-3 py-4">
            {PAGE_TYPE_ORDER.map((type) => {
              const groupPages = grouped.get(type) ?? [];
              if (groupPages.length === 0) return null;
              const isCollapsed = collapsed.has(type);
              return (
                <section key={type} className="mb-4">
                  <button
                    onClick={() => toggleGroup(type)}
                    className="flex w-full items-center gap-1.5 px-2 py-1 text-left"
                  >
                    {isCollapsed ? (
                      <ChevronRight className="size-3 text-muted-foreground" />
                    ) : (
                      <ChevronDown className="size-3 text-muted-foreground" />
                    )}
                    <span className={`size-1.5 rounded-full ${GROUP_DOT[type]}`} />
                    <h2
                      className={`text-[10px] font-semibold uppercase tracking-wider ${GROUP_ACCENT[type]}`}
                    >
                      {PAGE_TYPE_LABEL[type]}
                    </h2>
                    <span className="text-[10px] text-muted-foreground">
                      {groupPages.length}
                    </span>
                  </button>
                  {!isCollapsed && (
                    <ul className="mt-1 flex flex-col">
                      {groupPages.map((page) => {
                        const isSelected = page.id === selectedId;
                        const keep = isKept(page.id);
                        return (
                          <li key={page.id}>
                            <div
                              className={`group flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm transition-colors ${
                                isSelected
                                  ? "bg-primary/15 text-foreground"
                                  : "hover:bg-muted/60"
                              } ${!keep ? "opacity-50" : ""}`}
                            >
                              <button
                                aria-label={keep ? "Deselect page" : "Select page"}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  toggleSelection(page.id);
                                }}
                                className={`flex size-4 shrink-0 items-center justify-center rounded border ${
                                  keep
                                    ? "border-primary bg-primary text-primary-foreground"
                                    : "border-muted-foreground/40"
                                }`}
                              >
                                {keep && <Check className="size-3" />}
                              </button>
                              <button
                                onClick={() => setSelectedId(page.id)}
                                className={`flex-1 truncate text-left ${!keep ? "line-through" : ""}`}
                              >
                                {page.title}
                              </button>
                              {page.origin === "user" && (
                                <span className="rounded bg-amber-100 px-1 text-[9px] uppercase tracking-wider text-amber-800 dark:bg-amber-900 dark:text-amber-100">
                                  you
                                </span>
                              )}
                              {coverageScope && (hitCounts.get(page.id) ?? 0) > 0 && (
                                <span
                                  className="rounded bg-indigo-100 px-1 text-[9px] font-medium tabular-nums text-indigo-800 dark:bg-indigo-900 dark:text-indigo-100"
                                  title={`Estimated to document ${hitCounts.get(page.id)} target gap${hitCounts.get(page.id) === 1 ? "" : "s"}`}
                                >
                                  ~{hitCounts.get(page.id)}
                                </span>
                              )}
                              <span className="font-mono text-[10px] text-muted-foreground/70 tabular-nums">
                                {page.candidate_references.length}
                              </span>
                            </div>
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </section>
              );
            })}

            {state.draftPages.length === 0 && (
              <p className="px-2 py-4 text-center text-xs text-muted-foreground">
                No proposed pages.
              </p>
            )}
          </div>

          <div className="border-t border-border bg-background/80 p-3 backdrop-blur">
            <div className="flex items-center gap-2">
              <Plus className="size-3.5 shrink-0 text-muted-foreground" />
              <input
                placeholder="Add a page concept…"
                value={newConcept}
                onChange={(e) => setNewConcept(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && addPage()}
                className="h-7 flex-1 rounded-md border border-border bg-background px-2 text-xs outline-none focus:ring-2 focus:ring-ring/40"
              />
            </div>

            <div className="mt-3 grid grid-cols-2 gap-2">
              <button
                onClick={handleRepropose}
                disabled={busy || !agent}
                className="flex items-center justify-center gap-1.5 rounded-md border border-border bg-background px-3 py-1.5 text-xs hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50"
              >
                <RefreshCw className="size-3" />
                Re-propose
              </button>
              <button
                onClick={handleCancel}
                disabled={busy}
                className="rounded-md border border-border bg-background px-3 py-1.5 text-xs hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50"
              >
                Discard
              </button>
            </div>

            {impact && (
              <div className="mt-3 rounded-md border border-indigo-200 bg-indigo-50/60 px-2.5 py-2 text-[11px] text-indigo-900 dark:border-indigo-900 dark:bg-indigo-950/30 dark:text-indigo-100">
                <div className="flex items-center justify-between font-medium">
                  <span>Estimated impact</span>
                  <span className="tabular-nums">
                    ~{impact.estimatedGain} of {impact.targetTotal} gaps
                  </span>
                </div>
                {planBatchInfo && (
                  <p className="mt-1 text-indigo-700/80 dark:text-indigo-300/80">
                    Considered {planBatchInfo.gapsConsidered} gap
                    {planBatchInfo.gapsConsidered === 1 ? "" : "s"} · analyzed{" "}
                    {planBatchInfo.slicesAnalyzed} slice
                    {planBatchInfo.slicesAnalyzed === 1 ? "" : "s"} across{" "}
                    {planBatchInfo.areasAnalyzed} Area
                    {planBatchInfo.areasAnalyzed === 1 ? "" : "s"}
                    {impact.crossAreaFlows > 0
                      ? ` · ${impact.crossAreaFlows} cross-Area Flow${
                          impact.crossAreaFlows === 1 ? "" : "s"
                        }`
                      : ""}
                  </p>
                )}
                {impact.unaddressed.length > 0 && (
                  <p className="mt-1 text-indigo-700/80 dark:text-indigo-300/80">
                    {impact.unaddressed.length} target gap
                    {impact.unaddressed.length === 1 ? "" : "s"} not addressed by any
                    kept page.
                  </p>
                )}
                <p className="mt-1 text-[10px] text-indigo-700/70 dark:text-indigo-300/60">
                  From advisory references — the actual change is measured after
                  generation.
                </p>
              </div>
            )}

            {state.planningDecisions.length > 0 && (
              <details className="mt-3 rounded-md border border-border bg-background p-2 text-[11px]">
                <summary className="cursor-pointer font-medium">
                  {state.planningDecisions.length} hidden decision
                  {state.planningDecisions.length === 1 ? "" : "s"}
                </summary>
                <ul className="mt-2 space-y-2">
                  {state.planningDecisions.map((decision) => (
                    <li key={decision.key} className="rounded bg-muted/40 p-2">
                      <div className="font-medium">{decision.title}</div>
                      <div className="text-muted-foreground">
                        {decision.reason} · {new Date(decision.createdAt).toLocaleDateString()}
                        {decision.matchedPageId ? ` · Page ${decision.matchedPageId}` : ""}
                      </div>
                      <button
                        type="button"
                        onClick={() => void decisionApi({ op: "restore", key: decision.key })}
                        className="mt-1 font-medium text-primary hover:underline"
                      >
                        Restore
                      </button>
                    </li>
                  ))}
                </ul>
                <button
                  type="button"
                  onClick={() => void decisionApi({ op: "clear" })}
                  className="mt-2 text-muted-foreground hover:text-foreground hover:underline"
                >
                  Clear all
                </button>
              </details>
            )}

            <button
              onClick={handleApprove}
              disabled={busy || counts.keep === 0 || !agent}
              className="mt-2 flex w-full items-center justify-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground shadow-sm transition-colors hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {busy ? (
                <Loader2 className="size-3 animate-spin" />
              ) : (
                <Sparkles className="size-3" />
              )}
              Approve {counts.keep} page{counts.keep === 1 ? "" : "s"}
            </button>
            {!agent && (
              <p className="mt-2 flex items-start gap-1 text-[10px] text-amber-700 dark:text-amber-400">
                <AlertTriangle className="mt-0.5 size-2.5 shrink-0" />
                No agent available — install <code>claude</code> or <code>codex</code> and reload.
              </p>
            )}
          </div>
        </aside>

        {/* Right pane: detail */}
        <main className="flex min-w-0 flex-1 flex-col overflow-y-auto">
          {selected ? (
            <div className="px-12 py-10">
              <div className="mx-auto max-w-2xl">
                <div className="flex items-center gap-3">
                  <span
                    className={`${TYPE_BADGE[selected.type]} rounded px-2 py-0.5 text-[10px] font-medium uppercase tracking-wider`}
                  >
                    {PAGE_TYPE_LABEL[selected.type]}
                  </span>
                  <TypeMenu
                    current={selected.type}
                    onChange={async (t) => {
                      await editApi({ op: "update", id: selected.id, type: t });
                    }}
                  />
                  <div className="ml-auto">
                    <button
                      onClick={() => deletePage(selected.id)}
                      className="flex items-center gap-1 rounded p-1 text-muted-foreground hover:bg-muted hover:text-destructive"
                      aria-label="Remove this run"
                      title="Remove this run (not remembered)"
                    >
                      <Trash2 className="size-3.5" />
                    </button>
                  </div>
                </div>

                {editingTitle ? (
                  <input
                    autoFocus
                    value={titleDraft}
                    onChange={(e) => setTitleDraft(e.target.value)}
                    onBlur={commitTitleEdit}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") commitTitleEdit();
                      if (e.key === "Escape") setEditingTitle(false);
                    }}
                    className="mt-3 w-full border-0 border-b border-border bg-transparent px-0 py-1 text-3xl font-semibold tracking-tight outline-none focus:border-primary"
                  />
                ) : (
                  <h1 className="mt-3 text-3xl font-semibold tracking-tight">
                    <EditTrigger
                      action="Rename this page"
                      onEdit={() => {
                        setTitleDraft(selected.title);
                        setEditingTitle(true);
                      }}
                      className="hover:text-primary/90"
                    >
                      {selected.title}
                    </EditTrigger>
                  </h1>
                )}

                <div className="mt-6">
                  <p className="mb-1 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                    Purpose
                  </p>
                  {editingPurpose ? (
                    <textarea
                      autoFocus
                      value={purposeDraft}
                      onChange={(e) => setPurposeDraft(e.target.value)}
                      onBlur={commitPurposeEdit}
                      onKeyDown={(e) => {
                        if (e.key === "Escape") setEditingPurpose(false);
                      }}
                      rows={3}
                      className="w-full rounded-md border border-border bg-background px-3 py-2 text-sm leading-relaxed outline-none focus:ring-2 focus:ring-ring/40"
                    />
                  ) : (
                    <EditTrigger
                      action="Edit this page's purpose"
                      onEdit={() => {
                        setPurposeDraft(selected.purpose);
                        setEditingPurpose(true);
                      }}
                      className="rounded-md border border-transparent px-1 py-1 leading-relaxed text-foreground/85 hover:border-border hover:bg-muted/30"
                    >
                      {selected.purpose}
                    </EditTrigger>
                  )}
                </div>

                <div className="mt-6">
                  <p className="mb-1 flex items-center gap-2 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                    Topic
                    <span className="rounded bg-muted px-1.5 py-0 text-[9px] font-normal normal-case text-muted-foreground">
                      sent to the per-page agent
                    </span>
                  </p>
                  {editingTopic ? (
                    <textarea
                      autoFocus
                      value={topicDraft}
                      onChange={(e) => setTopicDraft(e.target.value)}
                      onBlur={commitTopicEdit}
                      onKeyDown={(e) => {
                        if (e.key === "Escape") setEditingTopic(false);
                      }}
                      rows={4}
                      className="w-full rounded-md border border-border bg-background px-3 py-2 text-sm leading-relaxed outline-none focus:ring-2 focus:ring-ring/40"
                    />
                  ) : (
                    <EditTrigger
                      action="Edit the topic sent to the per-page agent"
                      onEdit={() => {
                        setTopicDraft(selected.topic);
                        setEditingTopic(true);
                      }}
                      className="rounded-md border border-transparent px-1 py-1 font-mono text-xs leading-relaxed text-foreground/85 hover:border-border hover:bg-muted/30"
                    >
                      {selected.topic}
                    </EditTrigger>
                  )}
                </div>

                <div className="mt-8">
                  <div className="mb-2 flex items-baseline justify-between">
                    <h2 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                      Candidate references
                    </h2>
                    <span className="font-mono text-xs text-muted-foreground tabular-nums">
                      {selected.candidate_references.length}
                    </span>
                  </div>
                  {coverageScope && (
                    <p className="mb-2 text-[11px] text-indigo-700 dark:text-indigo-300">
                      {selectedHits.length > 0 ? (
                        <>
                          Estimated to move{" "}
                          <strong className="tabular-nums">
                            {selectedHits.length}
                          </strong>{" "}
                          target gap{selectedHits.length === 1 ? "" : "s"} to
                          Documented (highlighted below). Advisory — confirmed after
                          generation.
                        </>
                      ) : (
                        <>None of these references match a target gap in scope.</>
                      )}
                    </p>
                  )}
                  {selected.candidate_references.length === 0 ? (
                    <p className="rounded-md border border-dashed border-border/70 px-3 py-4 text-center text-xs text-muted-foreground">
                      The agent didn&apos;t propose specific references — they&apos;ll be discovered during generation.
                    </p>
                  ) : (
                    <ul className="flex flex-col gap-1">
                      {selected.candidate_references.map((ref, idx) => {
                        const Icon =
                          ref.kind === "symbol" || ref.kind === "lines"
                            ? FileCode2
                            : FileText;
                        const isTarget = targetSet.has(ref.path);
                        return (
                          <li
                            key={`${formatReference(ref)}-${idx}`}
                            className={`flex items-center gap-2 rounded-md border px-3 py-2 ${
                              isTarget
                                ? "border-indigo-300 bg-indigo-50/60 dark:border-indigo-800 dark:bg-indigo-950/30"
                                : "border-border/70 bg-muted/30"
                            }`}
                          >
                            <Icon className="size-3.5 shrink-0 text-muted-foreground" />
                            <span className="truncate font-mono text-xs">
                              <span className="text-foreground">{ref.path}</span>
                              {ref.kind === "symbol" && (
                                <>
                                  <span className="text-muted-foreground/50">{" · "}</span>
                                  <Hash className="-mt-0.5 inline size-3 text-primary/70" />
                                  <span className="text-primary">{ref.symbol}</span>
                                </>
                              )}
                              {ref.kind === "lines" && (
                                <span className="text-muted-foreground">
                                  :{ref.lines[0]}-{ref.lines[1]}
                                </span>
                              )}
                            </span>
                            {isTarget && (
                              <span className="ml-auto rounded bg-indigo-100 px-1.5 py-0 text-[10px] font-medium uppercase text-indigo-800 dark:bg-indigo-900 dark:text-indigo-100">
                                target gap
                              </span>
                            )}
                            <span
                              className={`${isTarget ? "" : "ml-auto"} rounded border border-border/60 px-1.5 py-0 text-[10px] font-normal uppercase text-muted-foreground`}
                            >
                              {ref.kind}
                            </span>
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </div>

                {selected.evidence && (
                  <div className="mt-8 rounded-lg border border-border bg-muted/20 p-4">
                    <h2 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                      Why this Page was proposed
                    </h2>
                    <dl className="mt-3 grid gap-3 text-xs sm:grid-cols-2">
                      <div>
                        <dt className="font-medium">Coverage gaps</dt>
                        <dd className="mt-1 text-muted-foreground">
                          {selected.evidence.targetFiles.join(", ") || "No explicit target files"}
                        </dd>
                      </div>
                      <div>
                        <dt className="font-medium">Planning slices</dt>
                        <dd className="mt-1 text-muted-foreground">
                          {selected.evidence.sourceSliceIds.join(", ") || "Discovery"}
                        </dd>
                      </div>
                      <div>
                        <dt className="font-medium">Areas</dt>
                        <dd className="mt-1 text-muted-foreground">
                          {selected.evidence.areaIds.join(", ") || "Not Area-scoped"}
                        </dd>
                      </div>
                      <div>
                        <dt className="font-medium">Nearby Pages extended</dt>
                        <dd className="mt-1 text-muted-foreground">
                          {selected.evidence.nearbyPageIds.join(", ") || "None"}
                        </dd>
                      </div>
                    </dl>
                    {selected.evidence.handoffs.length > 0 && (
                      <p className="mt-3 text-xs text-muted-foreground">
                        Handoffs: {selected.evidence.handoffs.map((handoff) => handoff.key).join(", ")}
                      </p>
                    )}
                    {selected.evidence.noveltyMatches.length > 0 && (
                      <div className="mt-3 rounded-md border border-amber-300 bg-amber-50 p-2 text-xs text-amber-900 dark:border-amber-900 dark:bg-amber-950/30 dark:text-amber-100">
                        Overlap warning: {selected.evidence.noveltyMatches.map((match) => `${match.title} (${Math.round(match.score * 100)}% ${match.reason})`).join(", ")}. Source overlap is advisory and does not remove a proposal.
                      </div>
                    )}
                  </div>
                )}

                {selected.origin === "agent" && (
                  <div className="mt-8 border-t border-border pt-6">
                    <h2 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                      Remove proposal
                    </h2>
                    <p className="mt-1 text-xs text-muted-foreground">
                      Choose whether this applies only to this run or should inform future plans.
                    </p>
                    <div className="mt-3 flex flex-wrap gap-2">
                      <button
                        type="button"
                        onClick={() => void deletePage(selected.id)}
                        className="rounded-md border border-border px-3 py-1.5 text-xs hover:bg-muted"
                      >
                        Remove this run
                      </button>
                      <button
                        type="button"
                        onClick={() => void rememberDecision(selected, "defer")}
                        disabled={!selected.evidence}
                        className="rounded-md border border-border px-3 py-1.5 text-xs hover:bg-muted disabled:opacity-50"
                      >
                        Defer until relevant code changes
                      </button>
                      <button
                        type="button"
                        onClick={() => void rememberDecision(selected, "not-useful")}
                        className="rounded-md border border-border px-3 py-1.5 text-xs hover:bg-muted"
                      >
                        Not useful for this wiki
                      </button>
                    </div>
                    {selected.evidence?.noveltyMatches.length ? (
                      <div className="mt-3 flex items-center gap-2">
                        <select
                          value={matchedPageId}
                          onChange={(event) => setMatchedPageId(event.target.value)}
                          className="h-8 rounded-md border border-border bg-background px-2 text-xs"
                        >
                          <option value="">Select existing Page…</option>
                          {selected.evidence.noveltyMatches.map((match) => (
                            <option key={match.pageId} value={match.pageId}>{match.title}</option>
                          ))}
                        </select>
                        <button
                          type="button"
                          disabled={!matchedPageId}
                          onClick={() => void rememberDecision(selected, "duplicate", matchedPageId)}
                          className="rounded-md border border-border px-3 py-1.5 text-xs hover:bg-muted disabled:opacity-50"
                        >
                          Already covered
                        </button>
                      </div>
                    ) : null}
                  </div>
                )}

                <div className="mt-10">
                  <SurveyView state={state} collapsibleDefault />
                </div>
              </div>
            </div>
          ) : (
            <div className="flex flex-1 items-center justify-center p-12 text-sm text-muted-foreground">
              All proposed pages were deleted. Add a concept on the left or re-propose.
            </div>
          )}
        </main>
      </div>
    </div>
  );
}

/**
 * The display half of a click-to-edit field: shows the current value and swaps
 * in the editor when activated.
 *
 * It has to be a real `<button>`. The title, purpose, and topic each used to be
 * a bare `onClick` on an `<h1>`/`<p>`, which a pointer could reach and a keyboard
 * could not: no tab stop, no Enter or Space, and nothing telling a screen-reader
 * user the text did anything at all. Renaming a proposed page — the whole point
 * of the review step — was mouse-only.
 *
 * The value stays the accessible *name* (so the field still announces what it
 * holds) and `action` becomes the description, which is the pairing a
 * click-to-edit control wants. `cursor-text` keeps the "this is editable prose"
 * affordance a button would otherwise lose.
 */
function EditTrigger({
  action,
  onEdit,
  className,
  children,
}: {
  /** What activating this does, e.g. "Rename this page". */
  action: string;
  onEdit: () => void;
  className?: string;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onEdit}
      title={action}
      className={`w-full cursor-text text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${className ?? ""}`}
    >
      {children}
    </button>
  );
}

function TypeMenu({
  current,
  onChange,
}: {
  current: PageType;
  onChange: (t: PageType) => void | Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  return (
    <div className="relative">
      <button
        onClick={() => setOpen((v) => !v)}
        className="flex items-center gap-1 rounded p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
        aria-label="Change page type"
      >
        <Pencil className="size-3" />
      </button>
      {open && (
        <div className="absolute left-0 top-7 z-10 w-32 overflow-hidden rounded-md border border-border bg-background shadow-md">
          {PAGE_TYPE_ORDER.map((t) => (
            <button
              key={t}
              onClick={() => {
                setOpen(false);
                if (t !== current) void onChange(t);
              }}
              className={`flex w-full items-center justify-between px-3 py-1.5 text-left text-xs hover:bg-muted ${
                t === current ? "font-medium text-foreground" : "text-muted-foreground"
              }`}
            >
              {PAGE_TYPE_LABEL[t]}
              {t === current && <Check className="size-3" />}
            </button>
          ))}
        </div>
      )}
      {open && (
        <div
          className="fixed inset-0 z-[5]"
          onClick={() => setOpen(false)}
          aria-hidden
        />
      )}
      <span className="sr-only">Open menu</span>
      <MoreHorizontal className="sr-only" />
    </div>
  );
}
