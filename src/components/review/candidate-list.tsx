"use client";

/**
 * The left column: the candidates in policy order, and the full change list.
 * A candidate row shows its unit, every source that listed it and where its
 * explanation stands; nothing here is a score or a verdict (ADR-0070).
 */

import { useRef, type KeyboardEvent } from "react";
import { CircleHelp, Loader2, Minus, TriangleAlert } from "lucide-react";
import { describeChange, SOURCE_LABEL } from "@/lib/review/reasons";
import type { ChangedFile, ReviewCandidate } from "@/lib/review/types";
import type { ExplanationState } from "./review-state";

const SOURCE_CHIP: Record<ReviewCandidate["sources"][number], string> = {
  "shared-page": "border-violet-500/40 text-violet-700 dark:text-violet-300",
  import: "border-sky-500/40 text-sky-700 dark:text-sky-300",
  occurrence: "border-amber-500/40 text-amber-800 dark:text-amber-300",
};

export function SourceChip({ source }: { source: ReviewCandidate["sources"][number] }) {
  return <span className={`rounded border px-1.5 py-px text-[10px] font-medium ${SOURCE_CHIP[source]}`}>{SOURCE_LABEL[source]}</span>;
}

function ExplanationMark({ state }: { state: ExplanationState | undefined }) {
  if (!state) return null;
  if (state.status === "running") return <Loader2 className="size-3.5 shrink-0 animate-spin text-muted-foreground" aria-label="Explaining" />;
  if (state.status === "failed") return <TriangleAlert className="size-3.5 shrink-0 text-destructive" aria-label="Explanation failed" />;
  return state.verdict === "concrete-question" ? (
    <CircleHelp className="size-3.5 shrink-0 text-primary" aria-label="Has a question for you" />
  ) : (
    <Minus className="size-3.5 shrink-0 text-muted-foreground" aria-label="No question yet" />
  );
}

/** Move the selection with the arrow keys, Home and End, like a listbox. */
function useListKeys(ids: readonly string[], selected: string | null, select: (id: string) => void) {
  const listRef = useRef<HTMLUListElement>(null);
  const onKeyDown = (e: KeyboardEvent) => {
    const at = selected ? ids.indexOf(selected) : -1;
    const next =
      e.key === "ArrowDown" ? Math.min(ids.length - 1, at + 1) : e.key === "ArrowUp" ? Math.max(0, at - 1) : e.key === "Home" ? 0 : e.key === "End" ? ids.length - 1 : null;
    if (next === null || next < 0 || !ids[next]) return;
    e.preventDefault();
    select(ids[next]);
    listRef.current?.querySelector(`[data-id="${CSS.escape(ids[next])}"]`)?.scrollIntoView({ block: "nearest" });
  };
  return { listRef, onKeyDown };
}

export function CandidateList({
  candidates,
  selected,
  onSelect,
  explanations,
}: {
  candidates: readonly ReviewCandidate[];
  selected: string | null;
  onSelect: (id: string) => void;
  explanations: Record<string, ExplanationState>;
}) {
  const { listRef, onKeyDown } = useListKeys(
    candidates.map((c) => c.id),
    selected,
    onSelect,
  );
  if (!candidates.length) {
    return <p className="px-4 py-6 text-sm text-muted-foreground">No untouched code was listed. The sources that could not run say so above.</p>;
  }
  return (
    <ul
      ref={listRef}
      role="listbox"
      aria-label="Candidates"
      aria-activedescendant={selected ? `candidate-${selected}` : undefined}
      tabIndex={0}
      onKeyDown={onKeyDown}
      className="min-h-0 flex-1 overflow-y-auto outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
    >
      {candidates.map((c, i) => {
        const active = c.id === selected;
        return (
          <li
            key={c.id}
            id={`candidate-${c.id}`}
            data-id={c.id}
            role="option"
            aria-selected={active}
            onClick={() => onSelect(c.id)}
            className={`cursor-pointer border-b border-border/60 px-3 py-2 text-xs ${active ? "bg-primary/[0.08]" : "hover:bg-muted/60"}`}
          >
            <div className="flex items-start gap-2">
              <span className="w-6 shrink-0 pt-px text-right font-mono text-[10px] text-muted-foreground">{i + 1}</span>
              <div className="min-w-0 flex-1">
                <div className="truncate font-mono" title={c.unit.key}>
                  <span className="text-muted-foreground">{c.unit.path}</span>
                  {c.unit.symbol && <span className="font-semibold text-foreground">#{c.unit.symbol}</span>}
                  {c.unit.lines && <span className="font-semibold text-foreground">#L{c.unit.lines[0]}-{c.unit.lines[1]}</span>}
                </div>
                <div className="mt-1 flex flex-wrap items-center gap-1">
                  {c.sources.map((s) => (
                    <SourceChip key={s} source={s} />
                  ))}
                  <span className="text-[10px] text-muted-foreground">
                    from {c.triggers.length} changed {c.triggers.length === 1 ? "unit" : "units"}
                    {c.order.test ? " · test" : ""}
                  </span>
                </div>
              </div>
              <ExplanationMark state={explanations[c.id]} />
            </div>
          </li>
        );
      })}
    </ul>
  );
}

export function ChangeList({ changes, selected, onSelect }: { changes: readonly ChangedFile[]; selected: string | null; onSelect: (path: string) => void }) {
  const { listRef, onKeyDown } = useListKeys(
    changes.map((c) => c.path),
    selected,
    onSelect,
  );
  return (
    <ul
      ref={listRef}
      role="listbox"
      aria-label="All changes"
      tabIndex={0}
      onKeyDown={onKeyDown}
      className="min-h-0 flex-1 overflow-y-auto outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
    >
      {changes.map((c) => (
        <li
          key={c.path}
          data-id={c.path}
          role="option"
          aria-selected={c.path === selected}
          onClick={() => onSelect(c.path)}
          className={`cursor-pointer border-b border-border/60 px-3 py-2 text-xs ${c.path === selected ? "bg-primary/[0.08]" : "hover:bg-muted/60"}`}
        >
          <div className="truncate font-mono" title={c.oldPath ? `${c.oldPath} → ${c.path}` : c.path}>
            {c.oldPath ? `${c.oldPath} → ` : ""}
            {c.path}
          </div>
          <div className="mt-0.5 text-[10px] text-muted-foreground">{describeChange(c)}</div>
          {c.unanalyzed.length > 0 && <div className="mt-0.5 text-[10px] text-amber-800 dark:text-amber-300">Not analysed: {c.unanalyzed.join("; ")}</div>}
        </li>
      ))}
    </ul>
  );
}
