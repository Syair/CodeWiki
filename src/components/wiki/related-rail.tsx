"use client";

import Link from "next/link";
import { Sparkles, Link2 } from "lucide-react";
import type { RelatedPageView } from "@/lib/wiki/reader/related";

/**
 * "Related pages" rail (ADR-0018, COD-18): the top pages that cite the same
 * code as the one being read, plus any cross-linked neighbour that also
 * overlaps. Each row self-explains *why* it's related — a "linked" chip when a
 * cross-link joins them, and the strongest shared **citation unit** (a symbol,
 * with a file-name fallback) — so the relatedness is legible, not a black-box
 * score. Overlap is what surfaces a candidate; the link is an annotation and a
 * ranking bonus, never the sole reason a page appears here (a purely-linked
 * page with no shared code won't show).
 *
 * The **Page relatedness** reader adapter (CONTEXT.md) — one of the two surfaces
 * that consume `relatedPagesForReader`; the knowledge graph view is the other.
 */
export function RelatedRail({
  related,
  hrefFor,
}: {
  related: RelatedPageView[];
  /** Where each row points. Rows are links, not buttons — see CrossLink. */
  hrefFor: (page: RelatedPageView) => string;
}) {
  return (
    <div className="mt-6 border-t border-border pt-4">
      <p className="flex items-center gap-1.5 pb-2 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
        <Sparkles className="size-3" />
        Related pages
      </p>
      <ul className="-mx-1.5 space-y-0.5">
        {related.map((r) => {
          const topName = r.sharedUnits[0] ? unitLabel(r.sharedUnits[0]) : null;
          const extra = r.sharedUnits.length - 1;
          return (
            <li key={r.pageId}>
              <Link
                href={hrefFor(r)}
                className="group block w-full rounded-md px-1.5 py-1.5 text-left transition-colors hover:bg-muted/60"
                title={relatedReason(r)}
              >
                <span className="block truncate text-xs font-medium text-foreground group-hover:text-primary">
                  {r.title}
                </span>
                <span className="mt-1 flex flex-wrap items-center gap-1 text-[10px]">
                  {r.linked && (
                    <span className="inline-flex items-center gap-0.5 rounded-full bg-indigo-100 px-1.5 py-px font-medium text-indigo-900 dark:bg-indigo-950 dark:text-indigo-100">
                      <Link2 className="size-2.5" />
                      linked
                    </span>
                  )}
                  {topName && (
                    <span className="inline-flex min-w-0 items-center gap-1 rounded-full bg-muted px-1.5 py-px text-muted-foreground">
                      <span className="opacity-70">shares</span>
                      <span className="truncate font-mono text-foreground/80">
                        {topName}
                      </span>
                      {extra > 0 && <span className="opacity-70">+{extra}</span>}
                    </span>
                  )}
                </span>
              </Link>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/**
 * Short label for a citation unit (ADR-0019): the symbol name for a
 * `path#symbol` unit, `file:start-end` for a line range, the basename for a
 * whole-file unit. The shown reason then matches the symbol-level signal.
 */
function unitLabel(unit: string): string {
  const i = unit.lastIndexOf("#");
  if (i === -1) return unit.split("/").pop() ?? unit; // whole file → basename
  const frag = unit.slice(i + 1);
  if (/^L\d+-\d+$/.test(frag)) {
    const base = unit.slice(0, i).split("/").pop() ?? unit.slice(0, i);
    return `${base}:${frag.slice(1)}`; // line range → file:start-end
  }
  return frag; // symbol name
}

/** Full, plain-English relatedness explanation for a row's hover title. */
function relatedReason(r: RelatedPageView): string {
  const parts: string[] = [];
  if (r.linked) parts.push("Cross-linked");
  if (r.sharedUnits.length > 0) parts.push(`Shares ${r.sharedUnits.join(", ")}`);
  return parts.join(" · ");
}
