"use client";

import { composing } from "./composition";

import { memo, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import {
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
import type { ActionResult } from "@/lib/http/action-result";
import type { BodyHit } from "@/lib/wiki/search/body-search";
import {
  readMapSearchIndex,
  readSearchIndex,
  searchBodies,
} from "@/lib/wiki/search/search-client";
import { prepareRanking, queryTerms, rankCandidates, type RankBudget, type RankedCandidate } from "@/lib/wiki/search/ranked-search";
import {
  indexPageCandidates,
  mapCandidates,
  pageCandidates,
  type CandidateData,
  type SearchTarget,
} from "@/lib/wiki/search/search-candidates";
import { pageUrl } from "@/lib/wiki/page/page-url";
import { highlightParts } from "./highlight";
import { useDialogPanel } from "./modal-shell";
import { ASK_SHORTCUT_LABEL } from "./ask-store";
import { useRouter } from "@/components/wiki/project-link";

/** Event other chrome (the sidebar's search button) fires to open us. */
export const OPEN_SEARCH_EVENT = "codewiki:open-search";
/** Event the reader listens for to scroll to a heading on the current page. */
export const SCROLL_HEADING_EVENT = "codewiki:scroll-heading";

/** Pages listed with no query at all. */
const BROWSE_LIMIT = 12;
/**
 * Idle time before a prose query goes to the server. Metadata matching is
 * local and stays instant at every keystroke; this only paces the one part of
 * search that costs a round trip.
 */
const BODY_SEARCH_DEBOUNCE_MS = 160;

const COMMAND_GROUP_LABEL = "Commands";
const BROWSE_GROUP_LABEL = "Pages";
const RESULTS_GROUP_LABEL = "Results";

/**
 * How many of each kind are recalled before the kinds are ranked together,
 * and how long the one list is: no kind's many weak hits can fill it.
 */
const ALL_KINDS_BUDGET: RankBudget = { recall: { feature: 5, "state-chart": 5, page: 8 }, limit: 12 };
/** The one kind a reader narrowed the list to. */
const NARROWED_LIMIT = 20;

/**
 * What the list is narrowed to. `page` is everything a Page result can be:
 * its title, a heading, cited code and its text.
 */
type KindFilter = "all" | "feature" | "state-chart" | "page";

function budgetFor(filter: KindFilter): RankBudget {
  if (filter === "all") return ALL_KINDS_BUDGET;
  return {
    recall: { feature: 0, "state-chart": 0, page: 0, [filter]: NARROWED_LIMIT },
    limit: NARROWED_LIMIT,
  };
}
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

type RankedResult = RankedCandidate<SearchTarget, CandidateData>;

/**
 * A rendered row: a command; a Page listed with no query; or one result of
 * the ranked list, which is a Feature, a State chart or a Page.
 */
type PaletteRow =
  | { kind: "command"; command: PaletteCommand }
  | { kind: "browse"; entry: Extract<SearchEntry, { kind: "page" }> }
  | { kind: "result"; result: RankedResult };

function groupLabel(row: PaletteRow): string {
  if (row.kind === "command") return COMMAND_GROUP_LABEL;
  return row.kind === "browse" ? BROWSE_GROUP_LABEL : RESULTS_GROUP_LABEL;
}

function rowKey(row: PaletteRow): string {
  if (row.kind === "command") return `command-${row.command.id}`;
  if (row.kind === "browse") return `browse-${row.entry.slug}`;
  // A result is one entity: a chart is its owner Page id and its chart id.
  return `result-${row.result.candidate.identity}`;
}

/** Commands whose terms cover every typed token; all of them with no query. */
function matchCommands(tokens: string[]): PaletteCommand[] {
  if (tokens.length === 0) return [...COMMANDS];
  return COMMANDS.filter((command) =>
    tokens.every((token) => command.terms.includes(token)),
  );
}

/**
 * The line under a result: the part its hit is on, unless that is its title;
 * then what the candidate says first after its title, if anything.
 */
function snippetOf({ candidate, best }: RankedResult): string | null {
  if (best.field !== "title") return best.text;
  if (candidate.kind === "state-chart") return null;
  return candidate.parts.find((part) => part.field === "primary")?.text ?? null;
}

/** What a result's row says it is, on the right. */
function resultLabel({ candidate, best }: RankedResult): string {
  const { data } = candidate;
  if (data.kind === "feature") return "Feature";
  if (data.kind === "state-chart") {
    return best.target.focus ? `State chart · ${best.target.focus.kind} ${best.target.focus.id}` : "State chart";
  }
  const type = data.type ? `${data.type.charAt(0).toUpperCase()}${data.type.slice(1)}` : "Page";
  return best.target.heading ? `${type} · ${best.target.heading}` : type;
}

/**
 * Cmd/Ctrl-K search over the whole wiki, in one ranked list.
 *
 * Three sources answer it. *Metadata* (Page titles and purposes, H2
 * headings, cited code) and the *Feature map* (Features and every State
 * chart) arrive in one fetch each per open and are matched here, so they stay
 * instant per keystroke. *Prose* is matched server-side
 * (`/api/search-body`), debounced, and lands a moment later.
 *
 * None of their scores is used: every Feature, State chart and Page is one
 * candidate with the same fields, ranked by one rule (`ranked-search.ts`), and
 * the list is ranked again when the prose lands. A Page is one result,
 * whichever of its title, sections, cited code or text matched, and opens at
 * the section the best hit is in.
 */
export function CommandPalette() {
  const [open, setOpen] = useState(false);
  const close = useCallback(() => setOpen(false), []);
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

  // Each open starts fresh before the field receives focus. A reset after
  // focus can erase a reader's first keystrokes.
  return open ? <PaletteDialog close={close} /> : null;
}

/** An index is loaded once per open. Retrying one index leaves the other intact. */
function useSearchSource<T>(read: () => Promise<ActionResult<T>>) {
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<ActionResult<T> | null>(null);
  useEffect(() => {
    let cancelled = false;
    void read().then(value => { if (!cancelled) setResult(value); });
    return () => { cancelled = true; };
  }, [read, attempt]);
  return {
    pending: !result,
    failed: result !== null && !result.ok,
    data: result?.ok ? result.data : null,
    retry: () => { setResult(null); setAttempt(n => n + 1); },
  };
}

function PaletteDialog({ close }: { close: () => void }) {
  const router = useRouter();
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState(0);
  const pages = useSearchSource(readSearchIndex);
  const map = useSearchSource(readMapSearchIndex);
  const entries = useMemo(() => pages.data ? unpackSearchIndex(pages.data.index) : [], [pages.data]);
  const pagePool = useMemo(() => indexPageCandidates(entries), [entries]);
  const [kindFilter, setKindFilter] = useState<KindFilter>("all");
  const [bodyAttempt, setBodyAttempt] = useState(0);
  /**
   * Prose results *and the query they answer*. Keeping the query alongside them
   * is what makes a stale group impossible: results whose query no longer
   * matches what is typed are simply not rendered, so the reader can never
   * click a row that answers something they have already edited away.
   */
  const [bodyResult, setBodyResult] = useState<{
    query: string;
    hits: BodyHit[];
    failed: boolean;
  } | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const descriptionId = useId();
  const { panelRef, dialogProps } = useDialogPanel({
    onClose: close,
    initialFocus: inputRef,
  });

  // Prose search. Every state write happens inside the timer so a keystroke
  // never re-renders synchronously from the effect body; the abort keeps a
  // superseded query from landing after the one that replaced it. Each result
  // is stamped with its query, including failures.
  useEffect(() => {
    const q = query.trim();
    if (!q) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void searchBodies(q, controller.signal).then((result) => {
        if (controller.signal.aborted || (!result.ok && result.aborted)) return;
        setBodyResult({ query: q, hits: result.ok ? result.data.hits : [], failed: !result.ok });
      });
    }, BODY_SEARCH_DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [query, bodyAttempt]);

  const tokens = useMemo(() => queryTerms(query), [query]);
  /** The Feature map's candidates: rebuilt when the index arrives, not per keystroke. */
  const mapPool = useMemo(() => mapCandidates({
    features: map.data?.features ?? [],
    charts: map.data?.charts ?? [],
  }), [map.data]);
  const rankMetadata = useMemo(
    () => prepareRanking([...mapPool, ...pagePool.candidates]),
    [mapPool, pagePool],
  );

  /** Prose results for the query as it stands now, or null while they lag. */
  const prose = useMemo(
    () => (bodyResult?.query === query.trim() ? bodyResult.hits : null),
    [bodyResult, query],
  );

  const includePages = kindFilter === "all" || kindFilter === "page";
  const results = useMemo<PaletteRow[]>(() => {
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
        ...(includePages ? entries : [])
          .filter((e): e is Extract<SearchEntry, { kind: "page" }> => e.kind === "page")
          .slice(0, BROWSE_LIMIT)
          .map((entry): PaletteRow => ({ kind: "browse", entry })),
      ];
    }

    // A passage can surface a Page that had no metadata hit. Rank that
    // query against the full merged pool and keep metadata reusable.
    const budget = budgetFor(kindFilter);
    const ranked = includePages && prose?.length
      ? rankCandidates([...mapPool, ...pageCandidates(pagePool, prose)], query, budget)
      : rankMetadata(tokens, budget);
    return [...commandRows, ...ranked.map((result): PaletteRow => ({ kind: "result", result }))];
  }, [entries, tokens, prose, mapPool, pagePool, rankMetadata, query, kindFilter, includePages]);

  // Results shrink as a query narrows; clamp rather than tracking the cursor
  // with an effect, so the highlighted row is always one that exists.
  const active = Math.min(selected, Math.max(0, results.length - 1));

  const navigate = (row: PaletteRow) => {
    close();
    if (row.kind === "command") {
      router.push(row.command.href);
      return;
    }
    if (row.kind === "browse") {
      const { entry } = row;
      router.push(pageUrl({ id: entry.id, title: entry.title, slug: entry.slug }));
      return;
    }
    // The hit's target already names the Feature, the chart at the state or
    // transition that matched, or the Page at the section it matched in.
    const { target } = row.result.best;
    router.push(target.url);
    if (target.heading) {
      // Same-page case: the reader never remounts, so tell it directly.
      window.dispatchEvent(new CustomEvent(SCROLL_HEADING_EVENT, { detail: target.heading }));
    }
  };

  const onInputKey = (e: React.KeyboardEvent) => {
    if (composing(e.nativeEvent)) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setSelected(Math.min(active + 1, Math.max(0, results.length - 1)));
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
      ?.scrollIntoView({ block: "nearest", behavior: "instant" });
  }, [active]);

  // Unresolved covers both the debounce gap and the request itself, so the
  // "no matches" line can never flash in the window before the spinner.
  const includeMap = kindFilter !== "page" && (tokens.length > 0 || kindFilter !== "all");
  const searchingProse = tokens.length > 0 && prose === null && includePages;
  const indexing = (includePages && pages.pending) || (includeMap && map.pending);
  const skipped = map.data?.skippedChartPages ?? 0;
  const failures = [
    { name: "Page index", failed: includePages && pages.failed, retry: pages.retry },
    {
      name: "Feature map",
      failed: includeMap && kindFilter !== "state-chart" && (map.failed || map.data?.unreadableMap),
      retry: map.retry,
    },
    {
      name: "State charts",
      failed: includeMap && kindFilter !== "feature" && (map.failed || skipped > 0),
      message: skipped ? `State chart search skipped ${skipped} ${skipped === 1 ? "Page" : "Pages"}.` : undefined,
      retry: map.retry,
    },
    {
      name: "Page text",
      failed: includePages && prose !== null && bodyResult?.failed,
      retry: () => { setBodyResult(null); setBodyAttempt(n => n + 1); },
    },
  ].filter(source => source.failed);
  return (
    <>
      <div
        className="fixed inset-0 z-40 bg-black/50"
        onClick={close}
      />
      <div className="fixed inset-x-0 top-[15vh] z-50 mx-auto w-full max-w-xl px-4">
        <div
          ref={panelRef}
          {...dialogProps}
          aria-label="Search the wiki"
          aria-describedby={descriptionId}
          className="overflow-hidden rounded-xl border border-border bg-background shadow-2xl outline-none"
        >
          <p className="sr-only" id={descriptionId}>
            Find Pages, Features and State charts in this project. Filter the results by type.
          </p>
          <div className="flex items-center gap-2 border-b border-border px-4">
            <Search className="size-4 shrink-0 text-muted-foreground" />
            <input
              ref={inputRef}
              value={query}
              onChange={(e) => {
                setQuery(e.target.value);
                setBodyResult(null);
                setSelected(0);
              }}
              onKeyDown={onInputKey}
              aria-label="Search or run a command"
              placeholder="Search Pages, Features, State charts or cited code…"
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

          {failures.map(({ name, retry, message }) => (
            <p key={name} role="status" className="border-b border-border px-4 py-2 text-xs">
              {message ?? `${name} unavailable. Results may be incomplete.`}{" "}
              <button type="button" aria-label={`Retry ${name}`} onClick={retry} className="font-medium underline">
                Retry
              </button>
            </p>
          ))}
          {results.length === 0 && indexing ? (
            <div className="flex h-24 items-center justify-center text-xs text-muted-foreground">
              <Loader2 className="mr-2 size-3.5 animate-spin" />
              Indexing…
            </div>
          ) : results.length === 0 && !searchingProse && failures.length === 0 && !(includePages && pages.data?.truncated) ? (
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
                      // The entity kind, and for a result the field its best hit is in.
                      data-row-kind={
                        row.kind === "result" ? row.result.candidate.kind : row.kind === "browse" ? "page" : row.kind
                      }
                      data-hit-field={row.kind === "result" ? row.result.best.field : undefined}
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
                      ) : row.kind === "browse" ? (
                        <span className="flex items-center gap-2.5">
                          <FileText className="size-3.5 shrink-0 text-muted-foreground" />
                          <span className="min-w-0 flex-1 truncate">{row.entry.title}</span>
                          <span className="shrink-0 text-[11px] capitalize text-muted-foreground">
                            {row.entry.type}
                          </span>
                        </span>
                      ) : (
                        <ResultRow result={row.result} tokens={tokens} />
                      )}
                    </button>
                  </li>
                );
              })}
              {tokens.length === 0 && indexing && (
                <li className="flex items-center gap-2 px-4 py-2 text-[11px] text-muted-foreground">
                  <Loader2 className="size-3 animate-spin" />
                  Loading pages…
                </li>
              )}
              {searchingProse && (
                <li className="flex items-center gap-2 px-4 py-2 text-[11px] text-muted-foreground">
                  <Loader2 className="size-3 animate-spin" />
                  Searching page text…
                </li>
              )}
            </ul>
          )}
          {includePages && pages.data?.truncated && (
            // The index ships whole only up to a ceiling; past it the route
            // sheds cited code first, then headings, so Pages go last.
            <p className="border-t border-border px-4 py-2 text-[11px] text-muted-foreground">
              This wiki&rsquo;s index was truncated: some headings and cited code
              may be missing.
            </p>
          )}
        </div>
      </div>
    </>
  );
}

const ICON_CLASS = "size-3.5 shrink-0 text-muted-foreground";
const RESULT_ICON = {
  feature: <LayoutGrid className={ICON_CLASS} />,
  "state-chart": <Waypoints className={ICON_CLASS} />,
  page: <FileText className={ICON_CLASS} />,
  heading: <Hash className={ICON_CLASS} />,
  text: <TextSearch className={ICON_CLASS} />,
} as const;

// Query edits often move a result or change only its highlighted passage.
const ResultHeading = memo(function ResultHeading({
  icon, title, label,
}: {
  icon: keyof typeof RESULT_ICON; title: string; label: string;
}) {
  return (
    <span className="flex items-center gap-2.5">
      {RESULT_ICON[icon]}
      <span className="min-w-0 flex-1 truncate">{title}</span>
      <span className="max-w-[45%] shrink-0 truncate text-[11px] text-muted-foreground">{label}</span>
    </span>
  );
});

/**
 * One ranked result. Its kind is written on every row, so a Feature or a
 * chart is never mistaken for a Page; a Page that matched in a section or in
 * its text says where.
 */
const ResultRow = memo(function ResultRow({ result, tokens }: { result: RankedResult; tokens: string[] }) {
  const { candidate, best } = result;
  const snippet = snippetOf(result);
  const icon =
    candidate.kind === "page" && best.field !== "title"
      ? best.target.heading
        ? "heading"
        : "text"
      : candidate.kind;
  return (
    <>
      <ResultHeading icon={icon} title={candidate.title} label={resultLabel(result)} />
      {snippet && (
        <span className="mt-0.5 line-clamp-2 block pl-6 text-xs leading-snug text-muted-foreground">
          {highlightParts(snippet, tokens).map((part, index) => part.match ? (
            <mark key={index} className="bg-transparent font-semibold text-foreground">
              {part.text}
            </mark>
          ) : part.text)}
        </span>
      )}
    </>
  );
});
