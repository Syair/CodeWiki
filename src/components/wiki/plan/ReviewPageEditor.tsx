"use client";

import { useState, type Dispatch } from "react";
import {
  Check,
  FileCode2,
  FileText,
  Hash,
  MoreHorizontal,
  Pencil,
  Trash2,
} from "lucide-react";
import type { PageType } from "@/lib/wiki/schema";
import type { DraftPage, OutlineStateSnapshot } from "./types";
import type { PlanningEditAction } from "@/lib/wiki/planning-client";
import { formatReference, PAGE_TYPE_ORDER } from "./types";
import { PAGE_TYPE_LABEL } from "../vocab";
import { SurveyView } from "./SurveyView";
import { EditTrigger } from "./edit-trigger";
import type {
  ReviewAction,
  ReviewEditField,
} from "./review-state";

const TYPE_BADGE: Record<PageType, string> = {
  flow: "bg-indigo-50 text-indigo-900 ring-1 ring-indigo-200 dark:bg-indigo-950 dark:text-indigo-100 dark:ring-indigo-800",
  overview:
    "bg-emerald-50 text-emerald-900 ring-1 ring-emerald-200 dark:bg-emerald-950 dark:text-emerald-100 dark:ring-emerald-800",
  module:
    "bg-slate-100 text-slate-800 ring-1 ring-slate-200 dark:bg-slate-800 dark:text-slate-200 dark:ring-slate-700",
  glossary:
    "bg-amber-50 text-amber-900 ring-1 ring-amber-200 dark:bg-amber-950 dark:text-amber-100 dark:ring-amber-800",
};

export type ReviewEditorActions = {
  dispatch: Dispatch<ReviewAction>;
  editApi: (action: PlanningEditAction) => Promise<boolean>;
  deletePage: (id: string) => Promise<void>;
  rememberDecision: (
    page: DraftPage,
    reason: "duplicate" | "defer" | "not-useful",
    existingPageId?: string,
  ) => Promise<void>;
  commitTitleEdit: () => Promise<void>;
  commitPurposeEdit: () => Promise<void>;
  commitTopicEdit: () => Promise<void>;
};

type Props = {
  state: OutlineStateSnapshot;
  selected: DraftPage | undefined;
  showCoverage: boolean;
  selectedHits: readonly string[];
  targetSet: ReadonlySet<string>;
  editing: ReviewEditField | null;
  editDraft: string;
  matchedPageId: string;
  actions: ReviewEditorActions;
};

/** The proposal-editor Module: one Page's evidence, edits, and decisions. */
export function ReviewPageEditor({
  state,
  selected,
  showCoverage,
  selectedHits,
  targetSet,
  editing,
  editDraft,
  matchedPageId,
  actions,
}: Props) {
  const {
    dispatch,
    editApi,
    deletePage,
    rememberDecision,
    commitTitleEdit,
    commitPurposeEdit,
    commitTopicEdit,
  } = actions;

  return (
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

                {editing === "title" ? (
                  <input
                    autoFocus
                    value={editDraft}
                    onChange={(e) =>
                      dispatch({ type: "change-edit", value: e.target.value })
                    }
                    onBlur={commitTitleEdit}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") commitTitleEdit();
                      if (e.key === "Escape") dispatch({ type: "finish-edit" });
                    }}
                    className="mt-3 w-full border-0 border-b border-border bg-transparent px-0 py-1 text-3xl font-semibold tracking-tight outline-none focus:border-primary"
                  />
                ) : (
                  <h1 className="mt-3 text-3xl font-semibold tracking-tight">
                    <EditTrigger
                      action="Rename this page"
                      onEdit={() => {
                        dispatch({
                          type: "begin-edit",
                          field: "title",
                          value: selected.title,
                        });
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
                  {editing === "purpose" ? (
                    <textarea
                      autoFocus
                      value={editDraft}
                      onChange={(e) =>
                        dispatch({ type: "change-edit", value: e.target.value })
                      }
                      onBlur={commitPurposeEdit}
                      onKeyDown={(e) => {
                        if (e.key === "Escape") dispatch({ type: "finish-edit" });
                      }}
                      rows={3}
                      className="w-full rounded-md border border-border bg-background px-3 py-2 text-sm leading-relaxed outline-none focus:ring-2 focus:ring-ring/40"
                    />
                  ) : (
                    <EditTrigger
                      action="Edit this page's purpose"
                      onEdit={() => {
                        dispatch({
                          type: "begin-edit",
                          field: "purpose",
                          value: selected.purpose,
                        });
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
                  {editing === "topic" ? (
                    <textarea
                      autoFocus
                      value={editDraft}
                      onChange={(e) =>
                        dispatch({ type: "change-edit", value: e.target.value })
                      }
                      onBlur={commitTopicEdit}
                      onKeyDown={(e) => {
                        if (e.key === "Escape") dispatch({ type: "finish-edit" });
                      }}
                      rows={4}
                      className="w-full rounded-md border border-border bg-background px-3 py-2 text-sm leading-relaxed outline-none focus:ring-2 focus:ring-ring/40"
                    />
                  ) : (
                    <EditTrigger
                      action="Edit the topic sent to the per-page agent"
                      onEdit={() => {
                        dispatch({
                          type: "begin-edit",
                          field: "topic",
                          value: selected.topic,
                        });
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
                  {showCoverage && (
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
                          onChange={(event) =>
                            dispatch({
                              type: "change-match",
                              value: event.target.value,
                            })
                          }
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

