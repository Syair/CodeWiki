"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { FileCode2, FileText, Hash, Loader2, Search } from "lucide-react";
import {
  type SearchEntry,
  type SearchIndexPayload,
  unpackSearchIndex,
} from "@/lib/wiki/search-payload";
import { pageUrl } from "@/lib/wiki/page-url";
import { useDialogPanel } from "./modal-shell";

/** Event other chrome (the sidebar's search button) fires to open us. */
export const OPEN_SEARCH_EVENT = "codewiki:open-search";
/** Event the reader listens for to scroll to a heading on the current page. */
export const SCROLL_HEADING_EVENT = "codewiki:scroll-heading";

const MAX_RESULTS = 12;
const KIND_ORDER: Record<SearchEntry["kind"], number> = {
  page: 0,
  heading: 1,
  reference: 2,
};
const GROUP_LABEL: Record<SearchEntry["kind"], string> = {
  page: "Pages",
  heading: "Headings",
  reference: "Code references",
};

function searchText(e: SearchEntry): string {
  if (e.kind === "page") return e.title;
  if (e.kind === "heading") return e.heading;
  return e.label;
}

function contextText(e: SearchEntry): string {
  if (e.kind === "page") return e.type;
  return e.pageTitle;
}

/**
 * Lower scores rank higher: 0 for a prefix match, 1 for a word-boundary
 * match, 2 for a bare substring. Every whitespace-separated token must match
 * the entry's text or its context, or the entry is out.
 */
function matchScore(e: SearchEntry, tokens: string[]): number | null {
  const haystack = `${searchText(e)} ${contextText(e)}`.toLowerCase();
  let total = 0;
  for (const tok of tokens) {
    const i = haystack.indexOf(tok);
    if (i === -1) return null;
    total += i === 0 ? 0 : /[^a-z0-9]/.test(haystack[i - 1]) ? 1 : 2;
  }
  return total;
}

/**
 * Cmd/Ctrl-K search over the whole wiki: page titles, H2 headings, and cited
 * code references. The corpus comes from /api/search-index in one fetch per
 * open; matching and ranking happen here. Headings navigate with an `?h=`
 * param the reader scrolls to (plus an event for the same-page case, where
 * the reader never remounts).
 */
export function CommandPalette() {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState(0);
  const [entries, setEntries] = useState<SearchEntry[] | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const close = useCallback(() => setOpen(false), []);
  const { panelRef, dialogProps } = useDialogPanel({
    open,
    onClose: close,
    initialFocus: inputRef,
  });

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setOpen((v) => !v);
      }
    };
    const onOpen = () => setOpen(true);
    window.addEventListener("keydown", onKey);
    window.addEventListener(OPEN_SEARCH_EVENT, onOpen);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener(OPEN_SEARCH_EVENT, onOpen);
    };
  }, []);

  // Fresh corpus per open — pages may have been generated since last time.
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setEntries(null);
    setQuery("");
    setSelected(0);
    // `no-cache`, not `no-store`: both give a fresh corpus on every open, but
    // `no-store` skips the HTTP cache entirely, so the ETag the route goes to the
    // trouble of computing never gets used and every open re-downloads the whole
    // index — 335 KB on this repo (AUD-014). `no-cache` stores the response and
    // revalidates, so an unchanged corpus costs a 304 instead.
    fetch("/api/search-index", { cache: "no-cache" })
      .then((r) =>
        r.ok ? (r.json() as Promise<{ index: SearchIndexPayload }>) : null,
      )
      .then((d) => {
        if (!cancelled) setEntries(d ? unpackSearchIndex(d.index) : []);
      })
      .catch(() => {
        if (!cancelled) setEntries([]);
      });
    // Focus is placed by useDialogPanel, which also has to restore it on close.
    return () => {
      cancelled = true;
    };
  }, [open]);

  const results = useMemo(() => {
    if (!entries) return [];
    const tokens = query.toLowerCase().split(/\s+/).filter(Boolean);
    if (tokens.length === 0) {
      // Browse mode: just the pages, in sidebar order.
      return entries.filter((e) => e.kind === "page").slice(0, MAX_RESULTS);
    }
    return entries
      .map((entry) => ({ entry, score: matchScore(entry, tokens) }))
      .filter((r): r is { entry: SearchEntry; score: number } => r.score !== null)
      .sort(
        (a, b) =>
          a.score - b.score ||
          KIND_ORDER[a.entry.kind] - KIND_ORDER[b.entry.kind] ||
          searchText(a.entry).localeCompare(searchText(b.entry)),
      )
      .slice(0, MAX_RESULTS)
      .map((r) => r.entry);
  }, [entries, query]);

  const navigate = (entry: SearchEntry) => {
    setOpen(false);
    if (entry.kind === "heading") {
      router.push(
        `${pageUrl({ id: entry.id, title: entry.pageTitle, slug: entry.slug })}?h=${encodeURIComponent(entry.heading)}`,
      );
      // Same-page case: the reader never remounts, so tell it directly.
      window.dispatchEvent(
        new CustomEvent(SCROLL_HEADING_EVENT, { detail: entry.heading }),
      );
    } else {
      const title = entry.kind === "page" ? entry.title : entry.pageTitle;
      router.push(pageUrl({ id: entry.id, title, slug: entry.slug }));
    }
  };

  const onInputKey = (e: React.KeyboardEvent) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setSelected((s) => Math.min(s + 1, results.length - 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setSelected((s) => Math.max(s - 1, 0));
    } else if (e.key === "Enter" && results[selected]) {
      navigate(results[selected]);
    }
    // Escape is handled at the document level by useDialogPanel, so it closes
    // the palette from a result row too — not only while the input has focus.
  };

  // Keep the selected row in view while arrowing through.
  useEffect(() => {
    listRef.current
      ?.querySelector('[data-selected="true"]')
      ?.scrollIntoView({ block: "nearest" });
  }, [selected]);

  if (!open) return null;

  return (
    <>
      <div
        className="fixed inset-0 z-40 bg-black/50"
        onClick={() => setOpen(false)}
      />
      <div className="fixed inset-x-0 top-[15vh] z-50 mx-auto w-full max-w-xl px-4">
        <div
          ref={panelRef}
          {...dialogProps}
          aria-label="Search the wiki"
          className="overflow-hidden rounded-xl border border-border bg-background shadow-2xl outline-none"
        >
          <div className="flex items-center gap-2 border-b border-border px-4">
            <Search className="size-4 shrink-0 text-muted-foreground" />
            <input
              ref={inputRef}
              value={query}
              onChange={(e) => {
                setQuery(e.target.value);
                setSelected(0);
              }}
              onKeyDown={onInputKey}
              placeholder="Search pages, headings, cited code…"
              className="h-12 w-full bg-transparent text-sm outline-none placeholder:text-muted-foreground"
            />
            <kbd className="rounded border border-border px-1.5 py-0.5 text-[10px] text-muted-foreground">
              esc
            </kbd>
          </div>

          {entries === null ? (
            <div className="flex h-24 items-center justify-center text-xs text-muted-foreground">
              <Loader2 className="mr-2 size-3.5 animate-spin" />
              Indexing…
            </div>
          ) : results.length === 0 ? (
            <p className="px-4 py-6 text-center text-sm text-muted-foreground">
              {query ? <>No matches for &ldquo;{query}&rdquo;.</> : "No pages yet."}
            </p>
          ) : (
            <ul ref={listRef} className="max-h-[50vh] overflow-y-auto py-1">
              {results.map((entry, i) => {
                const group =
                  i === 0 || results[i - 1].kind !== entry.kind
                    ? GROUP_LABEL[entry.kind]
                    : null;
                return (
                  <li key={`${entry.kind}-${entry.slug}-${searchText(entry)}`}>
                    {group && (
                      <p className="px-4 pb-1 pt-2 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                        {group}
                      </p>
                    )}
                    <button
                      data-selected={i === selected}
                      onClick={() => navigate(entry)}
                      onMouseMove={() => setSelected(i)}
                      className={`flex w-full items-center gap-2.5 px-4 py-2 text-left text-sm ${
                        i === selected ? "bg-muted" : ""
                      }`}
                    >
                      {entry.kind === "page" ? (
                        <FileText className="size-3.5 shrink-0 text-muted-foreground" />
                      ) : entry.kind === "heading" ? (
                        <Hash className="size-3.5 shrink-0 text-muted-foreground" />
                      ) : (
                        <FileCode2 className="size-3.5 shrink-0 text-muted-foreground" />
                      )}
                      <span
                        className={`min-w-0 flex-1 truncate ${
                          entry.kind === "reference" ? "font-mono text-xs" : ""
                        }`}
                      >
                        {searchText(entry)}
                      </span>
                      <span className="shrink-0 text-[11px] text-muted-foreground">
                        {entry.kind === "page" ? (
                          <span className="capitalize">{entry.type}</span>
                        ) : (
                          entry.pageTitle
                        )}
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </div>
    </>
  );
}
