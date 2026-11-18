"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  FileCode2,
  FileText,
  Hash,
  LayoutGrid,
  Loader2,
  MessageCircleQuestion,
  Search,
  TextSearch,
  Waypoints,
} from "lucide-react";
import { type SearchEntry, unpackSearchIndex } from "@/lib/wiki/search/search-payload";
import type { BodyHit } from "@/lib/wiki/search/body-search";
import {
  readMapSearchIndex,
  readSearchIndex,
  searchBodies,
} from "@/lib/wiki/search/search-client";
import {
  EMPTY_MAP_SEARCH_INDEX,
  searchMap,
  type ChartHit,
  type FeatureHit,
  type MapSearchIndex,
} from "@/lib/wiki/search/map-search";
import { pageUrl } from "@/lib/wiki/page/page-url";
import { highlightParts } from "./highlight";
import { BACKDROP_ENTER, PANEL_ENTER, useDialogPanel } from "./modal-shell";
import { ASK_SHORTCUT_LABEL } from "./ask-store";
import { useRouter } from "@/components/wiki/project-link";

/** Event other chrome (the sidebar's search button) fires to open us. */
export const OPEN_SEARCH_EVENT = "codewiki:open-search";
/** Event the reader listens for to scroll to a heading on the current page. */
export const SCROLL_HEADING_EVENT = "codewiki:scroll-heading";

/** Metadata matches shown while a query is active. */
const MAX_RESULTS = 8;
/** Pages listed with no query at all. */
const BROWSE_LIMIT = 12;
/**
 * Prose matches appended below them. One fewer than the route returns
 * (`MAX_BODY_RESULTS`), deliberately: a Page already listed by title has its
 * prose row dropped, so the spare hit is what keeps this group full when that
 * happens rather than leaving a gap.
 */
const MAX_BODY_ROWS = 5;
/**
 * Idle time before a prose query goes to the server. Metadata matching is
 * local and stays instant at every keystroke; this only paces the one part of
 * search that costs a round trip.
 */
const BODY_SEARCH_DEBOUNCE_MS = 160;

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
const BODY_GROUP_LABEL = "In page text";
const COMMAND_GROUP_LABEL = "Commands";
const FEATURE_GROUP_LABEL = "Features";
const CHART_GROUP_LABEL = "State charts";
/** Feature and State chart rows shown while every kind is listed. */
const MAX_FEATURE_ROWS = 5;
const MAX_CHART_ROWS = 3;
/** Rows of the one kind a reader narrowed the list to. */
const MAX_FILTERED_ROWS = 20;

/**
 * What the list is narrowed to. `page` is everything a Page result can be:
 * its title, a heading, cited code and its text.
 */
type KindFilter = "all" | "feature" | "state-chart" | "page";
const KIND_FILTERS: readonly { kind: KindFilter; label: string }[] = [
  { kind: "all", label: "All" },
  { kind: "feature", label: "Features" },
  { kind: "state-chart", label: "State charts" },
  { kind: "page", label: "Pages" },
];

/**
 * Non-search destinations the palette offers.
 *
 * Ask is listed because its floating button is the least discoverable control
 * in the reader (Ask is a synthesis surface, not a hidden one). It
 * navigates like every other palette row rather than raising
 * the overlay: the palette's whole vocabulary is "pick a place, go there", and
 * the chord in `keys` is the affordance for readers who want the panel instead.
 *
 * `terms` is what the row matches on, so "question" or "chat" finds it even
 * though the row is titled "Ask".
 */
const COMMANDS = [
  {
    id: "ask",
    title: "Ask the wiki",
    context: "Synthesis across Pages",
    href: "/wiki/ask",
    keys: ASK_SHORTCUT_LABEL,
    terms: "ask the wiki question chat synthesis answer",
  },
] as const;

type PaletteCommand = (typeof COMMANDS)[number];

/**
 * A rendered row. Metadata entries come from the client-held index; body hits
 * come from `/api/search-body`. They stay separate types rather than being
 * folded into {@link SearchEntry} because that type is the packed wire format
 * of the metadata index — a fourth kind there would silently pack as a
 * reference (see `search-payload.ts`).
 */
type PaletteRow =
  | { kind: "command"; command: PaletteCommand }
  | { kind: "feature"; hit: FeatureHit }
  | { kind: "state-chart"; hit: ChartHit }
  | { kind: "entry"; entry: SearchEntry }
  | { kind: "body"; hit: BodyHit };

function searchText(e: SearchEntry): string {
  if (e.kind === "page") return e.title;
  if (e.kind === "heading") return e.heading;
  return e.label;
}

function contextText(e: SearchEntry): string {
  if (e.kind === "page") return e.type;
  return e.pageTitle;
}

function groupLabel(row: PaletteRow): string {
  if (row.kind === "command") return COMMAND_GROUP_LABEL;
  if (row.kind === "feature") return FEATURE_GROUP_LABEL;
  if (row.kind === "state-chart") return CHART_GROUP_LABEL;
  return row.kind === "body" ? BODY_GROUP_LABEL : GROUP_LABEL[row.entry.kind];
}

function rowKey(row: PaletteRow): string {
  if (row.kind === "command") return `command-${row.command.id}`;
  if (row.kind === "feature") return `feature-${row.hit.featureId}`;
  // A chart is its owner Page id and its chart id, so one chart is one row.
  if (row.kind === "state-chart") return `chart-${row.hit.ownerPageId}-${row.hit.chartId}`;
  if (row.kind === "body") {
    return `body-${row.hit.slug}-${row.hit.heading ?? ""}`;
  }
  return `${row.entry.kind}-${row.entry.slug}-${searchText(row.entry)}`;
}

/** Commands whose terms cover every typed token; all of them with no query. */
function matchCommands(tokens: string[]): PaletteCommand[] {
  if (tokens.length === 0) return [...COMMANDS];
  return COMMANDS.filter((command) =>
    tokens.every((token) => command.terms.includes(token)),
  );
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
 * Cmd/Ctrl-K search over the whole wiki, from two sources that answer
 * different questions.
 *
 * *Metadata* — page titles, H2 headings, and cited code references — arrives
 * in one fetch per open and is matched here, so it stays instant per keystroke.
 * *Prose* is matched server-side (`/api/search-body`): the bodies are an order
 * of magnitude larger than the metadata index and cannot ship to the client, so
 * this half is debounced and lands a moment later underneath.
 *
 * A page already listed by title is not repeated as a prose hit — the row would
 * point at the same place the reader can already see.
 *
 * *Features* and *State charts* are a third source (`map-search.ts`), fetched
 * once per open like the metadata. They are a term match listed under their
 * own headings, in the Feature map's order: nothing scores them against the
 * Page results, so they are never interleaved with them.
 */
export function CommandPalette() {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState(0);
  const [entries, setEntries] = useState<SearchEntry[] | null>(null);
  /** The Feature map's corpus. Empty for a wiki with no readable Feature map. */
  const [mapIndex, setMapIndex] = useState<MapSearchIndex>(EMPTY_MAP_SEARCH_INDEX);
  const [kindFilter, setKindFilter] = useState<KindFilter>("all");
  /** The route shed part of the corpus to stay under its ceilings. */
  const [truncated, setTruncated] = useState(false);
  /**
   * Prose results *and the query they answer*. Keeping the query alongside them
   * is what makes a stale group impossible: results whose query no longer
   * matches what is typed are simply not rendered, so the reader can never
   * click a row that answers something they have already edited away.
   */
  const [bodyResult, setBodyResult] = useState<{
    query: string;
    hits: BodyHit[];
  } | null>(null);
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
    setTruncated(false);
    setQuery("");
    setSelected(0);
    setBodyResult(null);
    setMapIndex(EMPTY_MAP_SEARCH_INDEX);
    setKindFilter("all");
    void readSearchIndex().then((result) => {
      if (cancelled) return;
      setEntries(result.ok ? unpackSearchIndex(result.data.index) : []);
      setTruncated(result.ok && result.data.truncated);
    });
    // Beside the Page index and never ahead of it: a Feature map that fails
    // to load leaves this empty, and Page search is what it always was.
    void readMapSearchIndex().then((result) => {
      if (cancelled || !result.ok) return;
      setMapIndex({
        features: result.data.features ?? [],
        charts: result.data.charts ?? [],
      });
    });
    // Focus is placed by useDialogPanel, which also has to restore it on close.
    return () => {
      cancelled = true;
    };
  }, [open]);

  // Prose search. Every state write happens inside the timer so a keystroke
  // never re-renders synchronously from the effect body; the abort keeps a
  // superseded query from landing after the one that replaced it. Each result
  // is stamped with the query that produced it — a failure stamps an empty
  // result rather than leaving the previous query's rows standing.
  useEffect(() => {
    if (!open) return;
    const q = query.trim();
    const controller = new AbortController();
    const timer = setTimeout(() => {
      if (!q) {
        setBodyResult({ query: q, hits: [] });
        return;
      }
      void searchBodies(q, controller.signal).then((result) => {
        if (!result.ok && result.aborted) return;
        setBodyResult({ query: q, hits: result.ok ? result.data.hits : [] });
      });
    }, BODY_SEARCH_DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [open, query]);

  const tokens = useMemo(
    () => query.toLowerCase().split(/\s+/).filter(Boolean),
    [query],
  );

  /** Prose results for the query as it stands now, or null while they lag. */
  const prose = useMemo(
    () => (bodyResult?.query === query.trim() ? bodyResult.hits : null),
    [bodyResult, query],
  );

  const results = useMemo<PaletteRow[]>(() => {
    if (!entries) return [];
    const wants = (kind: Exclude<KindFilter, "all">) =>
      kindFilter === "all" || kindFilter === kind;
    // Commands lead: they are a short fixed list, so they neither crowd the
    // matches nor move as a query narrows. They are not a kind of result, so
    // a narrowed list leaves them out.
    const commandRows =
      kindFilter === "all"
        ? matchCommands(tokens).map((command): PaletteRow => ({ kind: "command", command }))
        : [];
    if (tokens.length === 0) {
      // Browse mode: the commands, then just the pages in sidebar order.
      return [
        ...commandRows,
        ...(wants("page") ? entries : [])
          .filter((e) => e.kind === "page")
          .slice(0, BROWSE_LIMIT)
          .map((entry): PaletteRow => ({ kind: "entry", entry })),
      ];
    }

    // Features, then State charts, each under its own heading and in the
    // map's order. They sit above the Page results and are not ranked
    // against them.
    const mapHits = searchMap(mapIndex, query);
    const mapRows: PaletteRow[] = [
      ...(wants("feature") ? mapHits.features : [])
        .slice(0, kindFilter === "all" ? MAX_FEATURE_ROWS : MAX_FILTERED_ROWS)
        .map((hit): PaletteRow => ({ kind: "feature", hit })),
      ...(wants("state-chart") ? mapHits.charts : [])
        .slice(0, kindFilter === "all" ? MAX_CHART_ROWS : MAX_FILTERED_ROWS)
        .map((hit): PaletteRow => ({ kind: "state-chart", hit })),
    ];
    if (!wants("page")) return [...commandRows, ...mapRows];

    const matched = entries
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

    const listedPages = new Set(
      matched.filter((e) => e.kind === "page").map((e) => e.slug),
    );
    const proseRows = (prose ?? [])
      .filter((hit) => !listedPages.has(hit.slug))
      .slice(0, MAX_BODY_ROWS);

    return [
      ...commandRows,
      ...mapRows,
      ...matched.map((entry): PaletteRow => ({ kind: "entry", entry })),
      ...proseRows.map((hit): PaletteRow => ({ kind: "body", hit })),
    ];
  }, [entries, tokens, prose, mapIndex, query, kindFilter]);

  // Results shrink as a query narrows; clamp rather than tracking the cursor
  // with an effect, so the highlighted row is always one that exists.
  const active = Math.min(selected, Math.max(0, results.length - 1));

  const navigate = (row: PaletteRow) => {
    setOpen(false);
    if (row.kind === "command") {
      router.push(row.command.href);
      return;
    }
    if (row.kind === "feature" || row.kind === "state-chart") {
      // The hit's URL already names the Feature, or the chart at the state
      // or transition that matched.
      router.push(row.hit.url);
      return;
    }
    if (row.kind === "body") {
      const { hit } = row;
      const url = pageUrl({ id: hit.id, title: hit.pageTitle, slug: hit.slug });
      router.push(
        hit.heading ? `${url}?h=${encodeURIComponent(hit.heading)}` : url,
      );
      if (hit.heading) {
        window.dispatchEvent(
          new CustomEvent(SCROLL_HEADING_EVENT, { detail: hit.heading }),
        );
      }
      return;
    }
    const { entry } = row;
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
      setSelected(Math.min(active + 1, results.length - 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setSelected(Math.max(active - 1, 0));
    } else if (e.key === "Enter" && results[active]) {
      navigate(results[active]);
    }
    // Escape is handled at the document level by useDialogPanel, so it closes
    // the palette from a result row too — not only while the input has focus.
  };

  // Keep the selected row in view while arrowing through.
  useEffect(() => {
    listRef.current
      ?.querySelector('[data-selected="true"]')
      ?.scrollIntoView({ block: "nearest" });
  }, [active]);

  if (!open) return null;

  // Unresolved covers both the debounce gap and the request itself, so the
  // "no matches" line can never flash in the window before the spinner.
  const searchingProse =
    tokens.length > 0 && prose === null && (kindFilter === "all" || kindFilter === "page");
  /** A snippet with the typed terms emphasized, as a prose row draws its passage. */
  const emphasized = (text: string) =>
    highlightParts(text, tokens).map((part, index) =>
      part.match ? (
        <mark key={index} className="bg-transparent font-semibold text-foreground">
          {part.text}
        </mark>
      ) : (
        <span key={index}>{part.text}</span>
      ),
    );

  return (
    <>
      <div
        className={`fixed inset-0 z-40 bg-black/50 ${BACKDROP_ENTER}`}
        onClick={() => setOpen(false)}
      />
      <div className="fixed inset-x-0 top-[15vh] z-50 mx-auto w-full max-w-xl px-4">
        <div
          ref={panelRef}
          {...dialogProps}
          aria-label="Search the wiki"
          className={`overflow-hidden rounded-xl border border-border bg-background shadow-2xl outline-none ${PANEL_ENTER}`}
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
              aria-label="Search or run a command"
              placeholder="Search Features, State charts, pages, cited code…"
              className="h-12 w-full bg-transparent text-sm outline-none placeholder:text-muted-foreground"
            />
            <kbd className="rounded border border-border px-1.5 py-0.5 text-[10px] text-muted-foreground">
              esc
            </kbd>
          </div>

          {/* Narrows the list to one kind. Buttons and not tabs: the list
              below is one list either way, and the arrow keys stay its. */}
          <div
            role="group"
            aria-label="Show results of kind"
            className="flex flex-wrap gap-1 border-b border-border px-3 py-1.5"
          >
            {KIND_FILTERS.map(({ kind, label }) => (
              <button
                key={kind}
                type="button"
                aria-pressed={kindFilter === kind}
                onClick={() => {
                  setKindFilter(kind);
                  setSelected(0);
                  inputRef.current?.focus();
                }}
                className={`rounded-md px-2 py-1 text-[11px] font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                  kindFilter === kind
                    ? "bg-primary/15 text-foreground"
                    : "text-muted-foreground hover:bg-muted hover:text-foreground"
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          {entries === null ? (
            <div className="flex h-24 items-center justify-center text-xs text-muted-foreground">
              <Loader2 className="mr-2 size-3.5 animate-spin" />
              Indexing…
            </div>
          ) : results.length === 0 && !searchingProse ? (
            <p className="px-4 py-6 text-center text-sm text-muted-foreground">
              {query ? (
                <>No matches for &ldquo;{query}&rdquo;.</>
              ) : kindFilter === "feature" || kindFilter === "state-chart" ? (
                "Type to search."
              ) : (
                "No pages yet."
              )}
            </p>
          ) : (
            <ul ref={listRef} className="max-h-[50vh] overflow-y-auto py-1">
              {results.map((row, i) => {
                const group =
                  i === 0 || groupLabel(results[i - 1]) !== groupLabel(row)
                    ? groupLabel(row)
                    : null;
                return (
                  <li key={rowKey(row)}>
                    {group && (
                      <p className="px-4 pb-1 pt-2 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                        {group}
                      </p>
                    )}
                    <button
                      type="button"
                      data-selected={i === active}
                      data-row-kind={row.kind}
                      onClick={() => navigate(row)}
                      onMouseMove={() => setSelected(i)}
                      className={`w-full px-4 py-2 text-left text-sm ${
                        i === active ? "bg-muted" : ""
                      }`}
                    >
                      {row.kind === "command" ? (
                        <span className="flex items-center gap-2.5">
                          <MessageCircleQuestion className="size-3.5 shrink-0 text-muted-foreground" />
                          <span className="min-w-0 flex-1 truncate">
                            {row.command.title}
                          </span>
                          <span className="shrink-0 text-[11px] text-muted-foreground">
                            {row.command.context}
                          </span>
                          {/* The chord lives on the row it triggers, so the
                              palette is where the shortcut is documented. */}
                          <kbd className="shrink-0 rounded border border-border px-1.5 py-0.5 text-[10px] text-muted-foreground">
                            {row.command.keys}
                          </kbd>
                        </span>
                      ) : row.kind === "feature" || row.kind === "state-chart" ? (
                        <>
                          <span className="flex items-center gap-2.5">
                            {row.kind === "feature" ? (
                              <LayoutGrid className="size-3.5 shrink-0 text-muted-foreground" />
                            ) : (
                              <Waypoints className="size-3.5 shrink-0 text-muted-foreground" />
                            )}
                            <span className="min-w-0 flex-1 truncate">{row.hit.title}</span>
                            {/* The kind is written on every row, so a result
                                is never mistaken for a Page. */}
                            <span className="shrink-0 text-[11px] text-muted-foreground">
                              {row.kind === "feature"
                                ? "Feature"
                                : row.hit.focus
                                  ? `State chart · ${row.hit.focus.kind} ${row.hit.focus.id}`
                                  : "State chart"}
                            </span>
                          </span>
                          {row.hit.snippet && (
                            <span className="mt-0.5 line-clamp-2 block pl-6 text-xs leading-snug text-muted-foreground">
                              {emphasized(row.hit.snippet)}
                            </span>
                          )}
                        </>
                      ) : row.kind === "body" ? (
                        <>
                          <span className="flex items-center gap-2.5">
                            <TextSearch className="size-3.5 shrink-0 text-muted-foreground" />
                            <span className="min-w-0 flex-1 truncate">
                              {row.hit.pageTitle}
                            </span>
                            {row.hit.heading && (
                              <span className="shrink-0 text-[11px] text-muted-foreground">
                                {row.hit.heading}
                              </span>
                            )}
                          </span>
                          <span className="mt-0.5 block pl-6 text-xs leading-snug text-muted-foreground">
                            {emphasized(row.hit.passage)}
                          </span>
                        </>
                      ) : (
                        <span className="flex items-center gap-2.5">
                          {row.entry.kind === "page" ? (
                            <FileText className="size-3.5 shrink-0 text-muted-foreground" />
                          ) : row.entry.kind === "heading" ? (
                            <Hash className="size-3.5 shrink-0 text-muted-foreground" />
                          ) : (
                            <FileCode2 className="size-3.5 shrink-0 text-muted-foreground" />
                          )}
                          <span
                            className={`min-w-0 flex-1 truncate ${
                              row.entry.kind === "reference"
                                ? "font-mono text-xs"
                                : ""
                            }`}
                          >
                            {searchText(row.entry)}
                          </span>
                          <span className="shrink-0 text-[11px] text-muted-foreground">
                            {row.entry.kind === "page" ? (
                              <span className="capitalize">{row.entry.type}</span>
                            ) : (
                              row.entry.pageTitle
                            )}
                          </span>
                        </span>
                      )}
                    </button>
                  </li>
                );
              })}
              {searchingProse && (
                <li className="flex items-center gap-2 px-4 py-2 text-[11px] text-muted-foreground">
                  <Loader2 className="size-3 animate-spin" />
                  Searching page text…
                </li>
              )}
            </ul>
          )}
          {entries !== null && truncated && (
            // The index ships whole only up to a ceiling; past it the route
            // sheds cited code first, then headings, so Pages go last.
            <p className="border-t border-border px-4 py-2 text-[11px] text-muted-foreground">
              This wiki&rsquo;s index was truncated: some headings and cited code
              may be missing. Page text search still covers every Page.
            </p>
          )}
        </div>
      </div>
    </>
  );
}
