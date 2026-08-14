"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from "react";
import {
  Activity,
  CalendarClock,
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  Map as MapIcon,
  ArrowRight,
  Gauge,
  Loader2,
  Combine,
  Network,
  Search,
  SlidersHorizontal,
  Boxes,
  Menu,
  X,
} from "lucide-react";
import type { PageSummary } from "@/lib/wiki/read";
import type { PageType } from "@/lib/wiki/schema";
import { roleOf } from "@/lib/wiki/schema";
import type { PageDriftSummary, RefStatus } from "@/lib/drift";
import type {
  OutlineStateSnapshot,
  OutlinePhase,
} from "@/components/wiki/plan/types";
import { STATE_DOT, STATE_LABEL, TYPE_ACCENT, PAGE_TYPE_LABEL } from "./vocab";
import { pageUrl, parseCanonicalPageSegment } from "@/lib/wiki/page-url";
import { activeAncestorSlugs } from "./sidebar-selection";
import { useDialogPanel } from "./modal-shell";

// Type no longer groups the sidebar (ADR-0013: navigation is a forest). It
// still orders roots and siblings so the Overview and Flows surface first.
const TYPE_ORDER: Record<PageType, number> = {
  overview: 0,
  flow: 1,
  module: 2,
  glossary: 3,
};

function byTypeThenTitle(a: PageSummary, b: PageSummary): number {
  return TYPE_ORDER[a.type] - TYPE_ORDER[b.type] || a.title.localeCompare(b.title);
}

/**
 * Navigation forest (ADR-0013): roots + children-by-parent derived from the
 * `parent` pointers. Pre-migration pages (no id/parent) all read as roots, so
 * this degrades to a flat list until the first consolidation/migration runs.
 *
 * Pure and hoisted out of the render body so the sidebar can memoize it — a
 * drag on the resize gutter re-renders at pointer frequency, and rebuilding a
 * few hundred pages' Set, Map, and two `localeCompare` sorts per move event is
 * work the width change cannot possibly have invalidated.
 */
export function buildForest(pages: readonly PageSummary[]): {
  roots: PageSummary[];
  childrenByParent: Map<string, PageSummary[]>;
} {
  const ids = new Set(pages.map((p) => p.id).filter(Boolean) as string[]);
  const childrenByParent = new Map<string, PageSummary[]>();
  const roots: PageSummary[] = [];
  for (const p of pages) {
    if (p.parent && ids.has(p.parent)) {
      const arr = childrenByParent.get(p.parent) ?? [];
      arr.push(p);
      childrenByParent.set(p.parent, arr);
    } else {
      roots.push(p);
    }
  }
  roots.sort(byTypeThenTitle);
  for (const arr of childrenByParent.values()) arr.sort(byTypeThenTitle);
  return { roots, childrenByParent };
}

/**
 * Keep matching pages reachable in the forest by retaining their ancestor
 * path. The returned expanded set is intentionally separate from the user's
 * collapsed state so clearing a filter restores their previous choices.
 */
export function filterPages(
  pages: readonly PageSummary[],
  rawQuery: string,
): {
  pages: PageSummary[];
  matchedCount: number;
  expandedAncestors: Set<string>;
} {
  const query = rawQuery.trim().toLocaleLowerCase();
  if (!query) {
    return { pages: [...pages], matchedCount: pages.length, expandedAncestors: new Set() };
  }

  const byId = new Map(
    pages.flatMap((page) => (page.id ? [[page.id, page] as const] : [])),
  );
  const matches = pages.filter((page) =>
    page.title.toLocaleLowerCase().includes(query),
  );
  const visibleSlugs = new Set<string>();
  const expandedAncestors = new Set<string>();

  for (const match of matches) {
    visibleSlugs.add(match.slug);
    let current = match;
    const seenIds = new Set<string>(current.id ? [current.id] : []);

    while (current.parent) {
      const parent = byId.get(current.parent);
      if (!parent || (parent.id && seenIds.has(parent.id))) break;
      visibleSlugs.add(parent.slug);
      expandedAncestors.add(parent.slug);
      if (parent.id) seenIds.add(parent.id);
      current = parent;
    }
  }

  return {
    pages: pages.filter((page) => visibleSlugs.has(page.slug)),
    matchedCount: matches.length,
    expandedAncestors,
  };
}

// Resizable sidebar width. Fixed 256px clipped long/nested titles with no
// recourse; this lets the user widen the rail and remembers the choice.
const SIDEBAR_WIDTH_KEY = "codewiki:sidebarWidth";
const SIDEBAR_MIN_W = 200;
const SIDEBAR_MAX_W = 480;
const SIDEBAR_DEFAULT_W = 256;

/**
 * Drag-to-resize the sidebar, persisted to localStorage. SSR renders the
 * default width and the saved value is applied after mount, so first paint
 * matches the server (no hydration mismatch). Returns the current width plus a
 * pointer-down handler for the resize gutter.
 */
function useSidebarWidth(): {
  width: number;
  startResize: (e: React.PointerEvent) => void;
} {
  const [width, setWidth] = useState(SIDEBAR_DEFAULT_W);

  useEffect(() => {
    // Read the saved width *after* mount, not during render: the server has no
    // localStorage, so initializing from it in render would make the client's
    // first paint (the saved width) disagree with the server's (the default)
    // and trip a hydration mismatch on the inline width. Post-mount setState is
    // the intended pattern for hydrating from an external store.
    const saved = Number(localStorage.getItem(SIDEBAR_WIDTH_KEY));
    if (Number.isFinite(saved) && saved >= SIDEBAR_MIN_W && saved <= SIDEBAR_MAX_W) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- hydrate from localStorage
      setWidth(saved);
    }
  }, []);

  const startResize = (e: React.PointerEvent) => {
    e.preventDefault();
    const startX = e.clientX;
    const startW = width;
    let latest = startW;
    // A high-rate pointer fires several moves per frame, and each setWidth
    // re-renders the whole page forest. Coalesce to one update per frame — the
    // rail can't move faster than it paints anyway.
    let frame = 0;
    const onMove = (ev: PointerEvent) => {
      latest = Math.min(
        SIDEBAR_MAX_W,
        Math.max(SIDEBAR_MIN_W, startW + (ev.clientX - startX)),
      );
      if (frame !== 0) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        setWidth(latest);
      });
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      if (frame !== 0) cancelAnimationFrame(frame);
      setWidth(latest);
      document.body.style.userSelect = "";
      try {
        localStorage.setItem(SIDEBAR_WIDTH_KEY, String(latest));
      } catch {
        // ignore — width just won't persist
      }
    };
    document.body.style.userSelect = "none";
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  };

  return { width, startResize };
}

const PHASE_LABEL: Partial<Record<OutlinePhase, string>> = {
  surveying: "Surveying…",
  outlining: "Outlining…",
  review: "Awaiting review",
  batching: "Generating pages…",
};


function PageLink({
  page,
  isSelected,
  state,
  selectedRef,
}: {
  page: PageSummary;
  isSelected: boolean;
  state: RefStatus | undefined;
  selectedRef?: React.Ref<HTMLAnchorElement>;
}) {
  return (
    <Link
      ref={selectedRef}
      href={pageUrl(page)}
      aria-current={isSelected ? "page" : undefined}
      className={`group flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-sm transition-colors ${
        isSelected
          ? "bg-primary/15 font-medium text-foreground"
          : "text-foreground/80 hover:bg-primary/5 hover:text-foreground"
      }`}
    >
      {/* A Category reads as a section header, not a page: a small icon +
          bolder title set it apart from the ordinary 3px type tick (ADR-0032). */}
      {roleOf(page) === "category" ? (
        <Boxes
          className="size-3.5 shrink-0 text-violet-500 dark:text-violet-400"
          aria-label="Category"
        />
      ) : (
        <span
          title={`${PAGE_TYPE_LABEL[page.type]} page`}
          className={`h-4 w-[3px] shrink-0 rounded-full ${TYPE_ACCENT[page.type]}`}
        />
      )}
      <span
        title={page.title}
        className={`flex-1 truncate ${roleOf(page) === "category" ? "font-semibold" : ""}`}
      >
        {page.title}
      </span>
      {/* Quiet freshness (ADR-0002): a dot only when the page needs attention —
          stale or broken. Fresh/unknown show nothing, so the eye lands on the
          few changed pages instead of a full column of dots. */}
      {(state === "stale" || state === "broken") && (
        <span
          title={STATE_LABEL[state]}
          className={`size-1.5 shrink-0 rounded-full ${STATE_DOT[state]}`}
        />
      )}
    </Link>
  );
}

/**
 * One node in the navigation forest (ADR-0013): a page link plus, when it has
 * sub-pages, an expand/collapse chevron and its nested subtree. Indents by
 * depth; type drives ordering, not grouping.
 */
function ForestNode({
  page,
  depth,
  childrenByParent,
  currentSlug,
  driftBySlug,
  collapsed,
  filterExpanded,
  activeAncestors,
  selectedRef,
  onToggle,
}: {
  page: PageSummary;
  depth: number;
  childrenByParent: Map<string, PageSummary[]>;
  currentSlug: string | null;
  driftBySlug: Record<string, RefStatus>;
  collapsed: Set<string>;
  filterExpanded: Set<string>;
  activeAncestors: Set<string>;
  selectedRef: React.RefObject<HTMLAnchorElement | null>;
  onToggle: (slug: string) => void;
}) {
  const kids = (page.id ? childrenByParent.get(page.id) : undefined) ?? [];
  const hasKids = kids.length > 0;
  const isCollapsed =
    collapsed.has(page.slug) &&
    !filterExpanded.has(page.slug) &&
    !activeAncestors.has(page.slug);
  const isSelected = page.slug === currentSlug;
  return (
    <li>
      <div className="flex items-stretch">
        {/* Indent guide rails: one faint vertical line per ancestor level so
            deep nesting (the forest runs 3–4 deep) reads as structure, not a
            flat wall of indented text. */}
        {Array.from({ length: depth }).map((_, i) => (
          <span key={i} className="w-3 shrink-0 border-l border-border/60" aria-hidden />
        ))}
        <div className="flex min-w-0 flex-1 items-center gap-0">
          {hasKids ? (
            <button
              type="button"
              onClick={() => onToggle(page.slug)}
              className="flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
              aria-expanded={!isCollapsed}
              aria-label={`${isCollapsed ? "Expand" : "Collapse"} ${page.title} section`}
              title={`${isCollapsed ? "Expand" : "Collapse"} ${page.title} section`}
            >
              {isCollapsed ? (
                <ChevronRight className="size-3.5" aria-hidden="true" />
              ) : (
                <ChevronDown className="size-3.5" aria-hidden="true" />
              )}
            </button>
          ) : (
            <span className="w-6 shrink-0" />
          )}
          <div className="min-w-0 flex-1">
            <PageLink
              page={page}
              isSelected={isSelected}
              state={driftBySlug[page.slug]}
              selectedRef={isSelected ? selectedRef : undefined}
            />
          </div>
        </div>
      </div>
      {hasKids && !isCollapsed && (
        <ul className="space-y-px">
          {kids.map((k) => (
            <ForestNode
              key={k.slug}
              page={k}
              depth={depth + 1}
              childrenByParent={childrenByParent}
              currentSlug={currentSlug}
              driftBySlug={driftBySlug}
              collapsed={collapsed}
              filterExpanded={filterExpanded}
              activeAncestors={activeAncestors}
              selectedRef={selectedRef}
              onToggle={onToggle}
            />
          ))}
        </ul>
      )}
    </li>
  );
}

export function WikiSidebar({
  pages,
  reviewQueueCount = 0,
}: {
  pages: PageSummary[];
  /** Pending review-queue pages (ADR-0021) — drives the Catch up badge. */
  reviewQueueCount?: number;
}) {
  const pathname = usePathname();
  const currentSegment = pathname?.startsWith("/wiki/")
    ? pathname.slice("/wiki/".length)
    : null;
  const currentId = currentSegment
    ? parseCanonicalPageSegment(currentSegment)?.id ?? null
    : null;
  const currentSlug = currentId
    ? pages.find((page) => page.id === currentId)?.slug ?? null
    : currentSegment;
  const onPlanRoute = pathname === "/wiki/plan";
  const onDriftRoute = pathname === "/wiki/drift";
  const onCoverageRoute = pathname?.startsWith("/wiki/coverage") ?? false;
  const onCatchupRoute = pathname === "/wiki/catchup";
  const onConsolidateRoute = pathname === "/wiki/consolidate";
  const onGraphRoute = pathname === "/wiki/graph";
  const onModelsRoute = pathname === "/wiki/models";
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [pageFilter, setPageFilter] = useState("");
  const [outlinePhase, setOutlinePhase] = useState<OutlinePhase>("idle");
  const [driftBySlug, setDriftBySlug] = useState<Record<string, RefStatus>>({});
  const [mobileOpen, setMobileOpen] = useState(false);
  const outlineEtagRef = useRef<string | null>(null);
  const outlineRequestRef = useRef(false);
  const selectedPageRef = useRef<HTMLAnchorElement>(null);
  const mobileCloseRef = useRef<HTMLButtonElement>(null);
  const { width, startResize } = useSidebarWidth();
  const closeMobile = useCallback(() => setMobileOpen(false), []);
  const { panelRef, dialogProps } = useDialogPanel({
    open: mobileOpen,
    onClose: closeMobile,
    initialFocus: mobileCloseRef,
  });

  useEffect(() => {
    if (!mobileOpen) return;
    const prior = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = prior;
    };
  }, [mobileOpen]);

  // The wiki layout persists across client-side page navigation, so the
  // sidebar keeps its old scroll position. Reveal the newly active row after
  // the pathname changes; `block: "nearest"` avoids needless movement when it
  // is already visible.
  useEffect(() => {
    selectedPageRef.current?.scrollIntoView({
      behavior: "smooth",
      block: "nearest",
    });
  }, [currentSlug]);

  // "Check all" (ADR-0002): one rollup fetch paints every page's freshness
  // dot. The key includes each page's generated_at, not just its slug, so the
  // dots refetch after a *regeneration* too — overwriting a page in place
  // leaves the slug set unchanged but bumps generated_at, and a router.refresh()
  // re-renders this sidebar (from the server layout) with the new value. Keying
  // on slug alone left the left-rail dot stale while the reader already showed
  // the page as fresh.
  const driftKey = pages
    .map((p) => `${p.slug}:${p.generatedAt ?? ""}`)
    .join(",");
  useEffect(() => {
    let cancelled = false;
    // `no-cache` so the route's ETag can answer 304 when nothing has drifted —
    // `no-store` would skip the cache and re-download the whole rollup.
    fetch("/api/drift?all=1", { cache: "no-cache" })
      .then((r) => (r.ok ? r.json() : null))
      .then((d: { pages: PageDriftSummary[] } | null) => {
        if (cancelled || !d) return;
        const map: Record<string, RefStatus> = {};
        for (const p of d.pages) map[p.slug] = p.state;
        setDriftBySlug(map);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [driftKey]);

  // Poll outline state so the "Plan pages" button can offer "Resume planning →"
  // when something is in flight.
  //
  // This sidebar is resident on every wiki route, so a flat 5s interval was a
  // request every five seconds for the entire time the app was open — in a
  // background tab, on an idle wiki, forever, to learn "still idle" (AUD-014).
  // Two things fix that without losing responsiveness where it matters:
  //
  //   - Nothing polls while the tab is hidden. A hidden tab cannot show the
  //     button, and the state is re-read the moment it comes back.
  //   - Idle backs off to 30s. A run in flight keeps the 5s cadence, because that
  //     is when the answer changes; an idle wiki's only source of change is
  //     another tab or process, which 30s notices soon enough for a nav affordance.
  //
  // Both cadences are wall-clock timeouts rather than an interval, so a slow
  // response cannot stack requests.
  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let active = false;

    const schedule = () => {
      if (cancelled || document.hidden) return;
      timer = setTimeout(tick, active ? 5_000 : 30_000);
    };

    const tick = async () => {
      if (cancelled || document.hidden) return;
      if (outlineRequestRef.current) return;
      outlineRequestRef.current = true;
      try {
        const headers = outlineEtagRef.current
          ? { "If-None-Match": outlineEtagRef.current }
          : undefined;
        const res = await fetch("/api/outline/state?fields=phase", {
          cache: "no-store",
          ...(headers ? { headers } : {}),
        });
        if (res.status !== 200) return;
        if (cancelled) return;
        const etag = res.headers.get("ETag");
        if (etag && /^"[^"]+"$/.test(etag)) outlineEtagRef.current = etag;
        const data = (await res.json()) as Pick<OutlineStateSnapshot, "phase">;
        if (cancelled) return;
        active =
          data.phase !== "idle" &&
          data.phase !== "summary" &&
          data.phase !== "error";
        setOutlinePhase(data.phase);
      } catch {
        // A failed check is not worth reporting in navigational chrome; the next
        // one will tell us.
      } finally {
        outlineRequestRef.current = false;
        schedule();
      }
    };

    // Coming back to the tab is the moment the answer is most likely stale.
    const onVisible = () => {
      if (document.hidden) {
        clearTimeout(timer);
        return;
      }
      clearTimeout(timer);
      void tick();
    };
    document.addEventListener("visibilitychange", onVisible);
    void tick();

    return () => {
      cancelled = true;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, []);

  const toggle = (slug: string) => {
    setCollapsed((s) => {
      const n = new Set(s);
      if (n.has(slug)) n.delete(slug);
      else n.add(slug);
      return n;
    });
  };

  const { childrenByParent } = useMemo(() => buildForest(pages), [pages]);
  const branchSlugs = useMemo(
    () =>
      new Set(
        pages
          .filter((page) => page.id && childrenByParent.has(page.id))
          .map((page) => page.slug),
      ),
    [childrenByParent, pages],
  );
  const allBranchesCollapsed =
    branchSlugs.size > 0 && [...branchSlugs].every((slug) => collapsed.has(slug));
  const toggleAll = () => {
    setCollapsed((current) => {
      const next = new Set(current);
      if (allBranchesCollapsed) {
        for (const slug of branchSlugs) next.delete(slug);
      } else {
        for (const slug of branchSlugs) next.add(slug);
      }
      return next;
    });
  };

  const planActive =
    outlinePhase !== "idle" && outlinePhase !== "summary" && outlinePhase !== "error";

  const {
    pages: visiblePages,
    matchedCount,
    expandedAncestors: filterExpanded,
  } = useMemo(() => filterPages(pages, pageFilter), [pageFilter, pages]);
  const { roots: visibleRoots, childrenByParent: visibleChildrenByParent } = useMemo(
    () => buildForest(visiblePages),
    [visiblePages],
  );
  const activeAncestors = useMemo(
    () => activeAncestorSlugs(pages, currentSlug),
    [pages, currentSlug],
  );

  return (
    <>
      <div className="absolute inset-x-0 top-0 z-20 flex h-11 items-center border-b border-border bg-background/95 px-3 backdrop-blur md:hidden">
        <button
          type="button"
          onClick={() => setMobileOpen(true)}
          aria-expanded={mobileOpen}
          aria-controls="wiki-navigation"
          className="flex h-8 items-center gap-2 rounded-md border border-border bg-background px-2.5 text-sm font-medium hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring"
        >
          <Menu className="size-4" aria-hidden="true" />
          Browse wiki
        </button>
      </div>
      {mobileOpen ? (
        // Tap-outside-to-close, and nothing more. Kept out of the accessibility
        // tree on purpose: exposed as a button it was a second control with the
        // same name as the X inside the drawer, so assistive tech offered two
        // identical "Close wiki navigation" targets. A keyboard user closes with
        // Escape or that X; this exists for the thumb.
        <button
          type="button"
          aria-hidden="true"
          tabIndex={-1}
          onClick={closeMobile}
          className="fixed inset-0 z-40 bg-black/50 md:hidden"
        />
      ) : null}
      <aside
        id="wiki-navigation"
        ref={panelRef}
        {...(mobileOpen ? dialogProps : {})}
        aria-label={mobileOpen ? "Wiki navigation" : undefined}
        style={
          { "--wiki-sidebar-width": `${width}px` } as CSSProperties
        }
        onClickCapture={(event) => {
          if (
            mobileOpen &&
            event.target instanceof Element &&
            event.target.closest("a[href]")
          ) {
            closeMobile();
          }
        }}
        className={`shrink-0 overflow-y-auto border-r border-border bg-sidebar px-3 py-4 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring md:static md:z-auto md:block md:w-[var(--wiki-sidebar-width)] ${
          mobileOpen
            ? "fixed inset-y-0 left-0 z-50 block w-[min(20rem,calc(100vw-3rem))] shadow-2xl"
            : "hidden"
        }`}
      >
        <div className="-mx-1 mb-3 flex items-center justify-between border-b border-border px-1 pb-3 md:hidden">
          <p className="text-sm font-semibold">Wiki navigation</p>
          <button
            ref={mobileCloseRef}
            type="button"
            onClick={closeMobile}
            aria-label="Close wiki navigation"
            className="flex size-8 items-center justify-center rounded-md hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring"
          >
            <X className="size-4" aria-hidden="true" />
          </button>
        </div>
      <nav aria-label="Wiki views" className="space-y-0.5">
        <Link
          href="/wiki/plan"
          title="Survey the codebase and propose a full set of wiki pages"
          className={`flex w-full items-center gap-2 rounded border-l-2 px-2 py-1.5 text-sm transition-colors ${
            onPlanRoute
              ? "border-primary bg-primary/10 font-medium text-foreground"
              : planActive
                ? "border-indigo-500 bg-indigo-50 font-medium text-indigo-900 hover:bg-indigo-100 dark:border-indigo-500 dark:bg-indigo-950/40 dark:text-indigo-100"
                : "border-transparent text-muted-foreground hover:bg-primary/5 hover:text-foreground"
          }`}
        >
          {planActive ? (
            <Loader2 className="size-3.5 shrink-0 animate-spin text-indigo-600 dark:text-indigo-300" />
          ) : (
            <MapIcon className="size-3.5 shrink-0" />
          )}
          <span className="flex-1 truncate">
            {planActive ? PHASE_LABEL[outlinePhase] ?? "Planning…" : "Plan pages"}
          </span>
          {planActive && <ArrowRight className="size-3 shrink-0" />}
        </Link>

        <NavLink
          href="/wiki/graph"
          active={onGraphRoute}
          title="See the wiki's shape as a force-directed graph — clusters, unlinked pages, and how pages link"
        >
          <Network className="size-3.5 shrink-0" />
          <span className="flex-1 truncate">Graph</span>
        </NavLink>

        <NavLink
          href="/wiki/catchup"
          active={onCatchupRoute}
          title="What changed in the code since you last reviewed the wiki"
        >
          <CalendarClock className="size-3.5 shrink-0" />
          <span className="flex-1 truncate">Catch up</span>
          {reviewQueueCount > 0 && (
            <span
              title={`${reviewQueueCount} page${reviewQueueCount === 1 ? "" : "s"} grown by agents or selections awaiting review`}
              className="shrink-0 rounded-full bg-indigo-100 px-1.5 py-0.5 text-[10px] font-semibold leading-none text-indigo-900 dark:bg-indigo-950 dark:text-indigo-100"
            >
              {reviewQueueCount > 99 ? "99+" : reviewQueueCount}
            </span>
          )}
        </NavLink>

        <NavLink
          href="/wiki/drift"
          active={onDriftRoute}
          title="Check whether each page's citations still match the current code"
        >
          <Activity className="size-3.5 shrink-0" />
          <span className="flex-1 truncate">
            Drift{" "}
            {/* Plain `text-muted-foreground`, not a /70 of it: muted already
                sits at 4.6:1 on the sidebar, and knocking it down took this to
                2.9:1 — the axe scan's only finding, on every route, since this
                rail is on all of them. */}
            <span className="font-normal text-muted-foreground">
              · Freshness
            </span>
          </span>
        </NavLink>

        <NavLink
          href="/wiki/coverage"
          active={onCoverageRoute}
          title="What the wiki covers and what it doesn't — documented, mapped, and unmapped files"
        >
          <Gauge className="size-3.5 shrink-0" />
          <span className="flex-1 truncate">Coverage</span>
        </NavLink>

        <NavLink
          href="/wiki/consolidate"
          active={onConsolidateRoute}
          title="Merge duplicate pages and re-file unparented content roots as the wiki grows"
        >
          <Combine className="size-3.5 shrink-0" />
          <span className="flex-1 truncate">Consolidate</span>
        </NavLink>

        <NavLink
          href="/wiki/models"
          active={onModelsRoute}
          title="Choose separate Agents, models, and effort for planning, page writing, and maintenance"
        >
          <SlidersHorizontal className="size-3.5 shrink-0" />
          <span className="flex-1 truncate">Model setup</span>
        </NavLink>
      </nav>

      <div className="-mx-3 my-3 border-t border-border" />

      {pages.length === 0 ? (
        <p className="px-2 text-xs text-muted-foreground">
          No pages in this project yet. Click <strong>Plan pages</strong> to
          propose a wiki, or <strong>New page</strong> in the top bar to
          generate one ad-hoc.
        </p>
      ) : (
        <>
          <div className="mb-2.5">
            <div className="flex items-center gap-1.5">
              <div className="relative min-w-0 flex-1">
                <Search
                  className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground"
                  aria-hidden="true"
                />
                <input
                  value={pageFilter}
                  onChange={(event) => setPageFilter(event.target.value)}
                  aria-label="Filter pages"
                  placeholder="Filter pages..."
                  className="h-8 w-full rounded-md border border-border bg-background/60 pl-8 pr-8 text-xs outline-none placeholder:text-muted-foreground focus:border-ring focus:ring-2 focus:ring-ring/30"
                />
                {pageFilter && (
                  <button
                    type="button"
                    onClick={() => setPageFilter("")}
                    aria-label="Clear page filter"
                    className="absolute right-1 top-1/2 flex size-6 -translate-y-1/2 items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <X className="size-3.5" aria-hidden="true" />
                  </button>
                )}
              </div>
              <button
                type="button"
                onClick={toggleAll}
                disabled={branchSlugs.size === 0}
                aria-label={
                  allBranchesCollapsed ? "Expand all page sections" : "Collapse all page sections"
                }
                title={
                  allBranchesCollapsed ? "Expand all page sections" : "Collapse all page sections"
                }
                className="flex size-6 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-40"
              >
                {allBranchesCollapsed ? (
                  <ChevronsUpDown className="size-3.5" aria-hidden="true" />
                ) : (
                  <ChevronsDownUp className="size-3.5" aria-hidden="true" />
                )}
              </button>
            </div>
            {pageFilter && (
              <p className="mt-1 px-1 text-[10px] text-muted-foreground" aria-live="polite">
                {matchedCount} {matchedCount === 1 ? "match" : "matches"}
              </p>
            )}
          </div>

          {pageFilter && visiblePages.length === 0 ? (
            <p className="px-2 text-xs text-muted-foreground" role="status">
              No pages match &ldquo;{pageFilter.trim()}&rdquo;.
            </p>
          ) : (
            <nav aria-label="Wiki pages">
              <ul className="space-y-px">
                {visibleRoots.map((p) => (
                  <ForestNode
                    key={p.slug}
                    page={p}
                    depth={0}
                    childrenByParent={visibleChildrenByParent}
                    currentSlug={currentSlug}
                    driftBySlug={driftBySlug}
                    collapsed={collapsed}
                    filterExpanded={filterExpanded}
                    activeAncestors={activeAncestors}
                    selectedRef={selectedPageRef}
                    onToggle={toggle}
                  />
                ))}
              </ul>
            </nav>
          )}

          <FreshnessLegend states={Object.values(driftBySlug)} />
        </>
      )}
      </aside>
      <div
        onPointerDown={startResize}
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize sidebar"
        title="Drag to resize"
        className="hidden w-1.5 shrink-0 cursor-col-resize bg-transparent transition-colors hover:bg-primary/30 md:block"
      />
    </>
  );
}

/** Left-aligned view nav item with an active accent bar (Catch up / Drift). */
function NavLink({
  href,
  active,
  title,
  children,
}: {
  href: string;
  active: boolean;
  title: string;
  children: React.ReactNode;
}) {
  return (
    <Link
      href={href}
      title={title}
      className={`flex w-full items-center gap-2 rounded border-l-2 px-2 py-1.5 text-sm transition-colors ${
        active
          ? "border-primary bg-primary/10 font-medium text-foreground"
          : "border-transparent text-muted-foreground hover:bg-primary/5 hover:text-foreground"
      }`}
    >
      {children}
    </Link>
  );
}

/**
 * Small key for the per-page status dots. Color alone isn't accessible (and a
 * new user has no idea what amber means), so this spells each observed state
 * out. Inactive states stay out of the rail: showing a red Broken key when no
 * page is broken reads like an alarm, even though it is only a legend entry.
 */
function FreshnessLegend({ states }: { states: readonly RefStatus[] }) {
  const active = new Set(states);
  const visibleStates = (["fresh", "stale", "broken", "unknown"] as const).filter((s) =>
    active.has(s),
  );

  return (
    <section className="mt-4 border-t border-border pt-3">
      <h2 className="px-1 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
        Freshness
      </h2>
      {visibleStates.length > 0 ? (
        <ul className="mt-1.5 space-y-1 px-1">
          {visibleStates.map((s) => (
            <li key={s} className="flex items-center gap-2 text-[11px] text-muted-foreground">
              <span className={`size-1.5 shrink-0 rounded-full ${STATE_DOT[s]}`} />
              <span>{STATE_LABEL[s]}</span>
            </li>
          ))}
        </ul>
      ) : (
        <p className="mt-1.5 px-1 text-[11px] text-muted-foreground">Checking…</p>
      )}
    </section>
  );
}
