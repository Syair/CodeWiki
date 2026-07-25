"use client";

import { useId, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  FolderTree,
  GitMerge,
  Loader2,
  Search,
  X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import type { PageSummary } from "@/lib/wiki/read";
import type { ApplyResults } from "@/lib/wiki/consolidate-apply";
import { readActionResponse } from "@/lib/http/action-result";
import { pageFileLabel } from "@/lib/wiki/page-location";
import { useDialogPanel } from "./modal-shell";

/**
 * Manual consolidation (ADR-0015) from the reader. The detection engine only
 * surfaces *auto-detected* candidates (reference-overlap thresholds), so a page
 * that doesn't score high enough — e.g. one orphaned by a regen — can't be
 * re-filed from the consolidate view. This modal lets the user pick any target
 * by hand and applies it through the same `/api/consolidate` apply path
 * (`applyReparent` / `applyMerge`), so ordering, link-rewrites, and the routing
 * map rebuild are all reused. Git stays the undo.
 *
 * - **move**  → re-parent this page under the chosen target (page survives).
 * - **merge** → dissolve this page into the chosen target (page is deleted; its
 *   references union up and inbound id-links rewrite to the survivor).
 */
type Mode = "move" | "merge";

type Props = {
  open: boolean;
  mode: Mode;
  onClose: () => void;
  /** This page's immutable id (ADR-0013). Null ⇒ pre-migration page, no-op. */
  pageId: string | null;
  slug: string;
  title: string;
  /** This page's current parent id, to mark it in the move list. */
  currentParentId: string | null;
  /** All pages in the project — the target pool and the forest for cycle-guard. */
  pages: PageSummary[];
  /** Re-parent succeeded — caller refreshes so the sidebar re-nests. */
  onReparented: () => void;
  /** Merge succeeded — caller navigates to the survivor (this page is gone). */
  onMerged: (keepSlug: string) => void;
};

export function OrganizeModal({
  open,
  mode,
  onClose,
  pageId,
  slug,
  title,
  currentParentId,
  pages,
  onReparented,
  onMerged,
}: Props) {
  // Transient state starts fresh each open: the parent remounts this component
  // with a `key` per open, so no reset-on-open effect is needed.
  const [query, setQuery] = useState("");
  const [targetId, setTargetId] = useState<string | null>(null);
  const [applying, setApplying] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const filterRef = useRef<HTMLInputElement>(null);
  const titleId = useId();
  const { panelRef, dialogProps } = useDialogPanel({
    open,
    closeDisabled: applying,
    onClose,
    initialFocus: filterRef,
  });

  // Descendants of this page (move mode only): re-parenting under one would
  // create a cycle, which the server rejects — exclude them so the picker can't
  // even offer it. Built from the forest `parent` pointers.
  const descendantIds = useMemo(() => {
    if (!pageId) return new Set<string>();
    const childrenOf = new Map<string, string[]>();
    for (const p of pages) {
      if (p.parent && p.id) {
        const arr = childrenOf.get(p.parent) ?? [];
        arr.push(p.id);
        childrenOf.set(p.parent, arr);
      }
    }
    const out = new Set<string>();
    const stack = [pageId];
    while (stack.length) {
      const cur = stack.pop()!;
      for (const child of childrenOf.get(cur) ?? []) {
        if (!out.has(child)) {
          out.add(child);
          stack.push(child);
        }
      }
    }
    return out;
  }, [pages, pageId]);

  const candidates = useMemo(() => {
    const q = query.trim().toLowerCase();
    return pages
      .filter((p) => p.id && p.id !== pageId)
      // Move can't target a descendant (cycle). Merge can target anything else.
      .filter((p) => (mode === "move" ? !descendantIds.has(p.id!) : true))
      .filter((p) => !q || p.title.toLowerCase().includes(q) || p.slug.includes(q))
      .sort((a, b) => a.title.localeCompare(b.title));
  }, [pages, pageId, mode, descendantIds, query]);

  if (!open) return null;

  const target = candidates.find((p) => p.id === targetId) ?? null;
  const isMerge = mode === "merge";

  async function apply() {
    if (!pageId || !target?.id) return;
    setApplying(true);
    setError(null);
    try {
      const body = isMerge
        ? { op: "apply", merges: [{ keep: target.id, dissolve: pageId }] }
        : { op: "apply", reparents: [{ page: pageId, newParent: target.id }] };
      const res = await fetch("/api/consolidate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const result = await readActionResponse<{
        ok: boolean;
        results?: ApplyResults;
      }>(res);
      if (!result.ok) {
        setError(result.error);
        setApplying(false);
        return;
      }
      const data = result.data;
      const failed = data.results?.failed ?? [];
      if (!data.ok || failed.length > 0) {
        setError(failed[0]?.error ?? "The operation could not be applied.");
        setApplying(false);
        return;
      }
      if (isMerge) onMerged(target.slug);
      else onReparented();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Request failed.");
      setApplying(false);
    }
  }

  return (
    <>
      <div className="fixed inset-0 z-40 bg-black/50" onClick={() => !applying && onClose()} />
      <div className="fixed inset-0 z-50 flex items-center justify-center p-6">
        <div
          ref={panelRef}
          {...dialogProps}
          aria-labelledby={titleId}
          className="flex max-h-[85vh] w-full max-w-lg flex-col overflow-hidden rounded-xl border border-border bg-background shadow-2xl outline-none"
        >
          <header className="flex items-center gap-3 border-b border-border bg-muted/30 px-5 py-3">
            {isMerge ? (
              <GitMerge className="size-4 text-primary" />
            ) : (
              <FolderTree className="size-4 text-primary" />
            )}
            <div className="min-w-0 flex-1">
              <h2 id={titleId} className="truncate text-sm font-semibold">
                {isMerge ? "Merge" : "Move"} &ldquo;{title}&rdquo;
                {isMerge ? " into…" : " under…"}
              </h2>
              <p className="font-mono text-[10px] text-muted-foreground">
                {pageFileLabel(slug)}
              </p>
            </div>
            <button
              onClick={() => !applying && onClose()}
              disabled={applying}
              aria-label="Close"
              className="rounded p-1 hover:bg-muted disabled:cursor-not-allowed disabled:opacity-40"
            >
              <X className="size-4 text-muted-foreground" />
            </button>
          </header>

          <div className="flex min-h-0 flex-1 flex-col p-5">
            {!pageId ? (
              <p className="rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-900 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-100">
                This page has no stable id yet, so it can&apos;t be re-filed.
                Regenerate it first to stamp an id.
              </p>
            ) : (
              <>
                {isMerge && (
                  <div className="mb-3 flex items-start gap-2 rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-900 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-100">
                    <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
                    <span>
                      <strong>This page will be deleted.</strong> Its references
                      merge into the target and any links to it are rewritten to
                      point there. Its sub-pages re-parent up. Git is the undo.
                    </span>
                  </div>
                )}

                <div className="relative mb-2">
                  <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
                  <input
                    // Focus is placed by useDialogPanel, not autoFocus — the
                    // hook has to see the opener still focused to restore it.
                    ref={filterRef}
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    placeholder="Filter pages…"
                    disabled={applying}
                    className="w-full rounded-md border border-border bg-background py-1.5 pl-8 pr-2 text-sm outline-none focus:border-primary disabled:opacity-50"
                  />
                </div>

                <ul className="-mx-1 min-h-0 flex-1 space-y-px overflow-y-auto px-1">
                  {candidates.length === 0 ? (
                    <li className="px-2 py-3 text-xs text-muted-foreground">
                      No matching pages.
                    </li>
                  ) : (
                    candidates.map((p) => {
                      const selected = p.id === targetId;
                      const isCurrentParent = p.id === currentParentId;
                      return (
                        <li key={p.slug}>
                          <button
                            disabled={applying}
                            onClick={() => setTargetId(p.id)}
                            className={`flex w-full items-center gap-2 rounded border px-2 py-1.5 text-left text-sm transition-colors disabled:cursor-not-allowed ${
                              selected
                                ? "border-primary bg-primary/10 font-medium"
                                : "border-transparent hover:bg-muted"
                            }`}
                          >
                            <span className="flex-1 truncate">{p.title}</span>
                            {isCurrentParent && !isMerge && (
                              <span className="shrink-0 rounded-full bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
                                current parent
                              </span>
                            )}
                            <span className="shrink-0 text-[10px] uppercase tracking-wider text-muted-foreground">
                              {p.type}
                            </span>
                          </button>
                        </li>
                      );
                    })
                  )}
                </ul>

                {error && (
                  <p className="mt-3 rounded-md border border-rose-300 bg-rose-50 px-3 py-2 text-xs text-rose-900 dark:border-rose-900 dark:bg-rose-950/40 dark:text-rose-100">
                    {error}
                  </p>
                )}
              </>
            )}
          </div>

          <footer className="flex items-center justify-between gap-3 border-t border-border bg-muted/20 px-5 py-3">
            <p className="text-[11px] text-muted-foreground">
              {target
                ? isMerge
                  ? `Dissolve into "${target.title}".`
                  : `Move under "${target.title}".`
                : "Pick a destination page."}
            </p>
            <div className="flex items-center gap-2">
              <Button variant="ghost" size="sm" onClick={onClose} disabled={applying}>
                Cancel
              </Button>
              <Button
                size="sm"
                variant={isMerge ? "destructive" : "default"}
                onClick={apply}
                disabled={!pageId || !target || applying}
              >
                {applying && <Loader2 className="size-3 animate-spin" />}
                {isMerge ? "Merge & delete" : "Move"}
              </Button>
            </div>
          </footer>
        </div>
      </div>
    </>
  );
}
