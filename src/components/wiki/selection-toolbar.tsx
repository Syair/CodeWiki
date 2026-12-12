"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Search, Sparkles, Loader2, ArrowRight, AlertCircle } from "lucide-react";
import type { GenPhase, GenUiPhase } from "@/lib/wiki/generation/gen-events";
import type { RelatedHit } from "@/lib/wiki/search/find-related";
import { findRelated as findRelatedPages } from "@/lib/wiki/search/search-client";
import type { AgentSelection } from "@/lib/agents/preferences";
import { readAgentChoice } from "./use-agents";
import { AgentModelBadge } from "./agent-model-control";
import { GEN_PHASE_SHORT_LABEL } from "./vocab";
import { useGeneration } from "./use-generation";
import { PANEL_ENTER } from "./modal-shell";
import { Link, useRouter } from "@/components/wiki/project-link";

/**
 * Feature 1 selection toolbar. Selecting text in a page floats two
 * actions near the selection:
 *   - Find related → read-only retrieval over the routing map (/api/find-related)
 *   - Expand       → generate a sub-page that deepens this page, parented to it
 *                    (a process-owned generation run, provenance "selection")
 * The selection itself is the precise control, so Expand uses the globally
 * preferred available Agent/model silently rather than prompting again. The
 * run is the project's generation run (COD-195), so leaving the page does not
 * stop it; the new Page is written whether or not this toolbar is still
 * showing.
 */

/** What /api/find-related returns — the lib type is the contract. */
type Related = RelatedHit;

/**
 * How long a `selectionchange` storm has to settle before the panel moves.
 * One frame is enough to coalesce a held Shift-Arrow without feeling laggy.
 */
const SELECTION_SETTLE_MS = 120;

function phaseLabel(phase: GenUiPhase): string {
  // Compact: this surface is a floating sliver, not a dialog.
  return Object.hasOwn(GEN_PHASE_SHORT_LABEL, phase)
    ? GEN_PHASE_SHORT_LABEL[phase as GenPhase]
    : "";
}

type Mode =
  | { kind: "toolbar" }
  | { kind: "related"; loading: boolean; results: Related[]; failed?: boolean }
  | { kind: "expanding"; error?: string; runAgent?: AgentSelection }
  | { kind: "expanded"; url: string; runAgent: AgentSelection };

type Selection = { text: string; top: number; left: number };

export function SelectionToolbar({
  contentRef,
  parentId,
}: {
  contentRef: React.RefObject<HTMLElement | null>;
  parentId: string | null;
}) {
  const router = useRouter();
  const [sel, setSel] = useState<Selection | null>(null);
  const [mode, setMode] = useState<Mode>({ kind: "toolbar" });
  const panelRef = useRef<HTMLDivElement>(null);
  const relatedRequest = useRef(0);
  // Never adopts a run on mount: the run belongs to the selection that
  // started it, and a toolbar on another Page has no selection to show it on.
  const generation = useGeneration({ attach: () => false });
  const { run: runGeneration } = generation;

  const dismiss = useCallback(() => {
    relatedRequest.current++;
    setSel(null);
    setMode({ kind: "toolbar" });
  }, []);

  // Capture a selection inside the article.
  //
  // `mouseup` alone would make the toolbar mouse-only: selecting with
  // Shift-Arrow, or Ctrl-A inside the article, fires no mouse event at all,
  // leaving the toolbar's two actions unreachable from the keyboard. `keyup` covers
  // the deliberate case and `selectionchange` the rest (a caret drag, a
  // programmatic selection, Select-All from a menu).
  //
  // `selectionchange` fires on every extended character, so it is debounced —
  // one frame's worth of settling, which also stops the panel from
  // re-positioning under a still-moving selection. The mouse and key paths
  // stay immediate: their event *is* the end of the gesture.
  useEffect(() => {
    // Re-read the live selection rather than trusting the event: by the time a
    // debounced tick runs, only the document knows what is selected.
    const evaluate = (target: EventTarget | null) => {
      // Interaction inside our own panel must not re-evaluate the selection —
      // clicking "Find related" collapses it, which would dismiss us.
      if (panelRef.current && target instanceof Node && panelRef.current.contains(target)) {
        return;
      }
      const selection = window.getSelection();
      const text = selection?.toString().trim() ?? "";
      const content = contentRef.current;
      if (!selection || text.length < 3 || !content || !selection.anchorNode) {
        dismiss();
        return;
      }
      if (!content.contains(selection.anchorNode)) {
        dismiss();
        return;
      }
      const rect = selection.getRangeAt(0).getBoundingClientRect();
      relatedRequest.current++;
      setSel({ text, top: rect.top, left: rect.left });
      setMode({ kind: "toolbar" });
    };

    const onMouseUp = (e: MouseEvent) => evaluate(e.target);
    const onKeyUp = (e: KeyboardEvent) => {
      // Escape has its own handler (dismiss); re-evaluating on it would
      // resurrect the panel from a selection the reader has just abandoned.
      if (e.key === "Escape") return;
      evaluate(e.target);
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onSelectionChange = () => {
      clearTimeout(timer);
      timer = setTimeout(() => evaluate(document.activeElement), SELECTION_SETTLE_MS);
    };

    document.addEventListener("mouseup", onMouseUp);
    document.addEventListener("keyup", onKeyUp);
    document.addEventListener("selectionchange", onSelectionChange);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("mouseup", onMouseUp);
      document.removeEventListener("keyup", onKeyUp);
      document.removeEventListener("selectionchange", onSelectionChange);
    };
  }, [contentRef, dismiss]);

  // Esc dismisses; scrolling dismisses unless a generation is in flight.
  useEffect(() => {
    if (!sel) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") dismiss();
    };
    const onScroll = () => {
      if (mode.kind === "toolbar" || mode.kind === "related") dismiss();
    };
    document.addEventListener("keydown", onKey);
    window.addEventListener("scroll", onScroll, true);
    return () => {
      document.removeEventListener("keydown", onKey);
      window.removeEventListener("scroll", onScroll, true);
    };
  }, [sel, mode.kind, dismiss]);

  const findRelated = useCallback(async () => {
    if (!sel) return;
    const request = ++relatedRequest.current;
    setMode({ kind: "related", loading: true, results: [] });
    const result = await findRelatedPages(sel.text);
    if (request !== relatedRequest.current) return;
    setMode({
      kind: "related",
      loading: false,
      failed: !result.ok,
      results: result.ok ? (result.data.related ?? []) : [],
    });
  }, [sel]);

  const expand = useCallback(async () => {
    if (!sel) return;
    setMode({ kind: "expanding" });

    const choice = await readAgentChoice("generation");
    if (!choice.ok) {
      setMode({ kind: "expanding", error: choice.reason });
      return;
    }
    // The selection read here, frozen for this run: a header change while it
    // works does not re-point it.
    const runAgent = choice.selection;
    setMode({ kind: "expanding", runAgent });

    const outcome = await runGeneration({
      agent: runAgent,
      topic: sel.text,
      parent: parentId ?? undefined,
      provenance: "selection",
    });
    if (outcome.ok) {
      setMode({ kind: "expanded", url: outcome.url, runAgent });
    } else {
      setMode({ kind: "expanding", error: outcome.message, runAgent });
    }
  }, [sel, parentId, runGeneration]);

  if (!sel) return null;

  const top = Math.max(8, sel.top - 46);
  const left = Math.min(Math.max(8, sel.left), (typeof window !== "undefined" ? window.innerWidth : 1024) - 320);

  return (
    <div
      ref={panelRef}
      style={{ position: "fixed", top, left, zIndex: 60 }}
      className={`w-72 overflow-hidden rounded-lg border border-border bg-background shadow-2xl ${PANEL_ENTER}`}
    >
      {mode.kind === "toolbar" && (
        <div
          role="toolbar"
          aria-label="Selection actions"
          className="flex divide-x divide-border"
        >
          <ToolbarButton onClick={findRelated} icon={<Search className="size-3.5" />}>
            Find related
          </ToolbarButton>
          <ToolbarButton onClick={expand} icon={<Sparkles className="size-3.5" />}>
            Expand
          </ToolbarButton>
        </div>
      )}

      {mode.kind === "related" && (
        <div className="max-h-72 overflow-y-auto p-1.5">
          <p className="px-2 py-1 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
            Related pages
          </p>
          {mode.loading ? (
            <div className="flex items-center gap-2 px-2 py-3 text-xs text-muted-foreground">
              <Loader2 className="size-3.5 animate-spin" /> Searching…
            </div>
          ) : mode.failed ? (
            <p role="status" className="px-2 py-3 text-xs">
              Related pages could not be searched.{" "}
              <button type="button" className="underline" onClick={findRelated}>Retry</button>
            </p>
          ) : mode.results.length === 0 ? (
            <p className="px-2 py-3 text-xs text-muted-foreground">
              No related pages. Try <strong>Expand</strong> to generate one.
            </p>
          ) : (
            <ul>
              {mode.results.map((r) => (
                <li key={r.id}>
                  {/* A real link, not a button that pushes (AUD-011, guarded
                      by reader.spec): Find related is retrieval, and its rows
                      have to Cmd-click, middle-click, and copy like every
                      other page link in the reader. */}
                  <Link
                    href={r.url}
                    onClick={dismiss}
                    className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-sm hover:bg-muted"
                  >
                    <span className="flex-1 truncate">{r.title}</span>
                    <ArrowRight className="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {mode.kind === "expanding" && (
        <div className="p-3">
          {mode.error ? (
            <div className="flex items-start gap-2 text-xs text-red-700 dark:text-red-300">
              <AlertCircle className="mt-0.5 size-3.5 shrink-0" />
              <span>{mode.error}</span>
            </div>
          ) : (
            <div className="flex items-center gap-2 text-xs text-muted-foreground">
              <Loader2 className="size-3.5 animate-spin" />
              <span>
                {generation.progress.phase === "idle"
                  ? "Starting…"
                  : phaseLabel(generation.progress.phase) || "Generating sub-page…"}
              </span>
            </div>
          )}
          {mode.runAgent ? (
            <AgentModelBadge selection={mode.runAgent} prefix="Run" className="mt-2" />
          ) : null}
          <p className="mt-2 truncate text-[11px] text-muted-foreground/70" title={sel.text}>
            “{sel.text}”
          </p>
        </div>
      )}

      {mode.kind === "expanded" && (
        <div className="p-3">
          <p className="text-xs font-medium text-emerald-700 dark:text-emerald-300">
            Sub-page generated.
          </p>
          <AgentModelBadge
            selection={mode.runAgent}
            prefix="Run"
            className="mt-2"
          />
          {/* Also a link (AUD-011). The refresh still fires on click: the new
              sub-page has to appear in the sidebar forest, which is server-
              rendered by the layout above this route. */}
          <Link
            href={mode.url}
            onClick={() => {
              dismiss();
              router.refresh();
            }}
            className="mt-2 flex w-full items-center justify-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90"
          >
            Open new page <ArrowRight className="size-3" aria-hidden="true" />
          </Link>
        </div>
      )}
    </div>
  );
}

function ToolbarButton({
  onClick,
  icon,
  children,
}: {
  onClick: () => void;
  icon: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="flex flex-1 items-center justify-center gap-1.5 px-3 py-2 text-xs font-medium text-foreground/80 transition-colors hover:bg-muted hover:text-foreground"
    >
      {icon}
      {children}
    </button>
  );
}
