"use client";

import { Check, ChevronDown, ChevronRight } from "lucide-react";
import type { PageType } from "@/lib/wiki/page/schema";
import { PAGE_TYPE_LABEL, PAGE_TYPE_STYLE } from "../vocab";
import type { DraftPage } from "@/lib/wiki/planning/outline-state";
import { PAGE_TYPE_ORDER } from "../vocab";

type Props = {
  grouped: ReadonlyMap<PageType, DraftPage[]>;
  selectedId: string;
  deselected: ReadonlySet<string>;
  collapsed: ReadonlySet<PageType>;
  showCoverage: boolean;
  hitCounts: ReadonlyMap<string, number>;
  onSelect: (id: string) => void;
  onTogglePage: (id: string) => void;
  onToggleGroup: (type: PageType) => void;
};

/** The proposal-list Module: selection and grouping, with no mutation I/O. */
export function ReviewTree({
  grouped,
  selectedId,
  deselected,
  collapsed,
  showCoverage,
  hitCounts,
  onSelect,
  onTogglePage,
  onToggleGroup,
}: Props) {
  const total = [...grouped.values()].reduce(
    (count, pages) => count + pages.length,
    0,
  );

  return (
    <div className="flex-1 overflow-y-auto px-3 py-4">
      {PAGE_TYPE_ORDER.map((type) => {
        const groupPages = grouped.get(type) ?? [];
        if (groupPages.length === 0) return null;
        const isCollapsed = collapsed.has(type);
        return (
          <section key={type} className="mb-4">
            <button
              onClick={() => onToggleGroup(type)}
              className="flex w-full items-center gap-1.5 px-2 py-1 text-left"
            >
              {isCollapsed ? (
                <ChevronRight className="size-3 text-muted-foreground" />
              ) : (
                <ChevronDown className="size-3 text-muted-foreground" />
              )}
              <span className={`size-1.5 rounded-full ${PAGE_TYPE_STYLE[type].dot}`} />
              <h2
                className={`text-[10px] font-semibold uppercase tracking-wider ${PAGE_TYPE_STYLE[type].text}`}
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
                  const keep = !deselected.has(page.id);
                  const hits = hitCounts.get(page.id) ?? 0;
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
                          onClick={(event) => {
                            event.stopPropagation();
                            onTogglePage(page.id);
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
                          onClick={() => onSelect(page.id)}
                          className={`flex-1 truncate text-left ${!keep ? "line-through" : ""}`}
                        >
                          {page.title}
                        </button>
                        {page.origin === "user" && (
                          <span className="rounded bg-amber-100 px-1 text-[9px] uppercase tracking-wider text-amber-800 dark:bg-amber-900 dark:text-amber-100">
                            you
                          </span>
                        )}
                        {showCoverage && hits > 0 && (
                          <span
                            className="rounded bg-indigo-100 px-1 text-[9px] font-medium tabular-nums text-indigo-800 dark:bg-indigo-900 dark:text-indigo-100"
                            title={`Estimated to document ${hits} target gap${hits === 1 ? "" : "s"}`}
                          >
                            ~{hits}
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

      {total === 0 && (
        <p className="px-2 py-4 text-center text-xs text-muted-foreground">
          No proposed pages.
        </p>
      )}
    </div>
  );
}
