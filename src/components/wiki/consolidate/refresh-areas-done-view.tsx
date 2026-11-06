"use client";

/**
 * Refresh Areas' terminal report. The headline is the Unmapped delta, and the
 * caveat below it is the point of the whole workflow: newly claimed files are
 * Mapped, not Documented — Coverage is where that handoff continues.
 */

import { ArrowRight } from "lucide-react";
import type { AreaRefreshResult } from "@/lib/wiki/consolidation/consolidate-client";

export function RefreshDone({
  result,
  onCoverage,
}: {
  result: AreaRefreshResult;
  onCoverage: () => void;
}) {
  return (
    <div className="mt-7 space-y-4">
      <div className="rounded-md border border-emerald-300 bg-emerald-50 px-4 py-3 text-sm text-emerald-900 dark:border-emerald-900 dark:bg-emerald-950/40 dark:text-emerald-100">
        <p className="font-medium">Area partition refreshed.</p>
        <p className="mt-1">
          Unmapped {result.beforeUnmapped} <ArrowRight className="inline size-3" />{" "}
          {result.afterUnmapped} · {result.assigned} files assigned ·{" "}
          {result.created.length} Areas created · {result.dissolved.length} dissolved.
        </p>
        <p className="mt-1 text-xs opacity-80">
          Newly claimed files are now Mapped, not Documented. The Gap list is the
          handoff to normal Area planning.
        </p>
      </div>
      {result.areas.length > 0 && (
        <details className="rounded-md border border-border px-4 py-3">
          <summary className="cursor-pointer text-xs font-medium">
            Resulting Area counts
          </summary>
          <ul className="mt-2 divide-y divide-border">
            {result.areas.map((area) => (
              <li
                key={area.id ?? area.title}
                className="flex items-center justify-between gap-3 py-1.5 text-xs"
              >
                <span className="truncate">{area.title}</span>
                <span className="shrink-0 tabular-nums text-muted-foreground">
                  {area.documented} documented · {area.mapped} mapped ·{" "}
                  {area.total} total
                </span>
              </li>
            ))}
          </ul>
        </details>
      )}
      <button
        type="button"
        onClick={onCoverage}
        className="inline-flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90"
      >
        Open updated Coverage <ArrowRight className="size-3" />
      </button>
    </div>
  );
}
