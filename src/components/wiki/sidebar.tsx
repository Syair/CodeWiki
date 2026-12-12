"use client";

import { useEffect, useRef, useState, type CSSProperties } from "react";
import {
  Activity,
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  LayoutGrid,
  Map as MapIcon,
  ArrowRight,
  Gauge,
  Loader2,
  Combine,
  MessageCircleQuestion,
  Search,
  SlidersHorizontal,
  Boxes,
  Menu,
  X,
} from "lucide-react";
import type { PageSummary } from "@/lib/wiki/store/read";
import { roleOf } from "@/lib/wiki/page/schema";
import type { RefStatus } from "@/lib/drift/check";
import { STATE_DOT, STATE_LABEL, PAGE_TYPE_STYLE, PAGE_TYPE_LABEL } from "./vocab";
import { pageUrl, resolvePageSegment } from "@/lib/wiki/page/page-url";
import { useSidebarForest } from "./sidebar-forest";
import {
  useResidentConsolidationDue,
  useResidentDriftSummary,
  useResidentPlanningPhase,
} from "./sidebar-residents";
import { ASK_SHORTCUT_LABEL } from "./ask-store";
import { useMobileSidebar, useSidebarWidth } from "./sidebar-shell";
import { BACKDROP_ENTER } from "./modal-shell";
import type { OutlinePhase } from "@/lib/wiki/planning/outline-phase";
import { Link, useWikiPathname } from "@/components/wiki/project-link";

const PHASE_LABEL: Partial<Record<OutlinePhase, string>> = {
  surveying: "Surveying…",
  outlining: "Outlining…",
  review: "Awaiting review",
  batching: "Generating pages…",
  categorizing: "Organizing Categories…",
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
          bolder title set it apart from the ordinary 3px type tick. */}
      {roleOf(page) === "category" ? (
        // Decorative: an `aria-label` here would name the icon *inside* the
        // link, so the row's accessible name would lead with "Category" before
        // the title it is actually about. The icon is hidden and the role is
        // spoken as visually-hidden text after the title instead.
        <Boxes
          className="size-3.5 shrink-0 text-violet-500 dark:text-violet-400"
          aria-hidden="true"
        />
      ) : (
        <span
          title={`${PAGE_TYPE_LABEL[page.type]} page`}
          className={`h-4 w-[3px] shrink-0 rounded-full ${PAGE_TYPE_STYLE[page.type]?.tick ?? ""}`}
        />
      )}
      <span
        data-page-title={page.title}
        className={`min-w-0 flex-1 ${isSelected ? "max-md:truncate md:[overflow-wrap:anywhere]" : "truncate"} ${roleOf(page) === "category" ? "font-semibold" : ""}`}
      >
        {page.title}
        {/* Comma, not a bracketed word: the accessible name concatenates
            adjacent text with no whitespace, so " (Category)" announced as
            "Auth flow(Category)". */}
        {roleOf(page) === "category" && <span className="sr-only">, Category</span>}
      </span>
      {/* Quiet freshness: a dot only when the page needs attention —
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
 * One node in the navigation forest: a page link plus, when it has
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

/** A single hint for the forest. Only the title under the pointer or
 * keyboard focus is measured, and showing it never reflows the rows. */
function PageTitleHint({ sidebar }: { sidebar: React.RefObject<HTMLElement | null> }) {
  const [hint, setHint] = useState<{ title: string; position: CSSProperties } | null>(null);

  useEffect(() => {
    const rail = sidebar.current;
    if (!rail) return;
    let timer: ReturnType<typeof setTimeout>;
    let focused: HTMLElement | null = null;
    const hide = () => {
      clearTimeout(timer);
      focused = null;
      setHint(null);
    };
    const place = (label: HTMLElement) => {
      const box = label.getBoundingClientRect();
      const bounds = rail.getBoundingClientRect();
      if (box.bottom <= bounds.top || box.top >= bounds.bottom || label.scrollWidth <= label.clientWidth) {
        setHint(null);
        return;
      }
      const left = bounds.right + 8;
      const position = box.top < window.innerHeight / 2
        ? { left, top: Math.max(bounds.top, box.top - 6) }
        : { left, bottom: Math.max(0, window.innerHeight - box.bottom - 6) };
      setHint({ title: label.dataset.pageTitle!, position });
    };
    const show = (event: Event) => {
      const link = event.target instanceof Element ? event.target.closest("a") : null;
      if (event instanceof MouseEvent && event.relatedTarget instanceof Node && link?.contains(event.relatedTarget)) return;
      hide();
      const label = link?.querySelector<HTMLElement>("[data-page-title]");
      if (!label || link?.hasAttribute("aria-current")) return;
      if (event.type === "focusin") {
        focused = label;
        place(label);
      } else {
        timer = setTimeout(() => place(label), 250);
      }
    };
    // Tab can scroll the rail *after* focusin. Follow the focused row,
    // while letting a pointer scroll dismiss its passing hint.
    const onScroll = () => {
      if (focused) place(focused);
      else hide();
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (focused && focused.scrollWidth > focused.clientWidth) event.preventDefault();
      hide();
    };
    rail.addEventListener("pointerover", show);
    rail.addEventListener("focusin", show);
    rail.addEventListener("scroll", onScroll);
    const dismiss = ["pointerleave", "focusout", "click"] as const;
    for (const type of dismiss) rail.addEventListener(type, hide);
    window.addEventListener("resize", hide);
    document.addEventListener("keydown", onKey, true);
    return () => {
      clearTimeout(timer);
      rail.removeEventListener("pointerover", show);
      rail.removeEventListener("focusin", show);
      rail.removeEventListener("scroll", onScroll);
      for (const type of dismiss) rail.removeEventListener(type, hide);
      window.removeEventListener("resize", hide);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [sidebar]);

  return hint && (
    <div
      aria-hidden
      data-page-title-hint
      style={hint.position}
      className="pointer-events-none fixed z-30 max-w-sm rounded-md border border-border bg-popover px-3 py-1.5 text-sm text-popover-foreground shadow-md [overflow-wrap:anywhere] max-md:hidden"
    >
      {hint.title}
    </div>
  );
}

export function WikiSidebar({
  pages,
}: {
  pages: PageSummary[];
}) {
  const pathname = useWikiPathname();
  const currentSlug = pathname?.startsWith("/wiki/")
    ? (resolvePageSegment(pathname.slice("/wiki/".length), pages)?.page.slug ?? null)
    : null;
  // The map and a Feature read on it are one view.
  const onFeatureMapRoute =
    pathname === "/wiki/features" || (pathname?.startsWith("/wiki/features/") ?? false);
  const onPlanRoute = pathname === "/wiki/plan";
  const onDriftRoute = pathname === "/wiki/drift";
  const onCoverageRoute = pathname?.startsWith("/wiki/coverage") ?? false;
  const onConsolidateRoute = pathname === "/wiki/consolidate";
  const onModelsRoute = pathname === "/wiki/models";
  const onAskRoute = pathname === "/wiki/ask";
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [pageFilter, setPageFilter] = useState("");
  const selectedPageRef = useRef<HTMLAnchorElement>(null);

  // Three internal Modules, one rail (COD-203): what the forest looks like,
  // what the resident reads say, and how the shell is sized and opened.
  const forest = useSidebarForest({
    pages,
    currentSlug,
    filter: pageFilter,
    collapsed,
  });
  const { states: driftBySlug, failed, retry } = useResidentDriftSummary(pages);
  const { phase: outlinePhase, active: planActive } = useResidentPlanningPhase();
  const consolidationDue = useResidentConsolidationDue({
    pageCount: pages.length,
    onConsolidateRoute,
  });
  const { width, startResize } = useSidebarWidth();
  const {
    open: mobileOpen,
    setOpen: setMobileOpen,
    close: closeMobile,
    closeRef: mobileCloseRef,
    panelRef,
    dialogProps,
  } = useMobileSidebar();

  // The wiki layout persists across client-side page navigation, so the
  // sidebar keeps its old scroll position. Reveal the newly active row after
  // the pathname changes; `block: "nearest"` avoids needless movement when it
  // is already visible.
  useEffect(() => {
    selectedPageRef.current?.scrollIntoView({
      behavior: "instant",
      block: "nearest",
    });
  }, [currentSlug]);

  const toggle = (slug: string) => {
    setCollapsed((s) => {
      const n = new Set(s);
      if (n.has(slug)) n.delete(slug);
      else n.add(slug);
      return n;
    });
  };

  const {
    visiblePages,
    roots: visibleRoots,
    childrenByParent: visibleChildrenByParent,
    matchedCount,
    filterExpanded,
    branchSlugs,
    allBranchesCollapsed,
    activeAncestors,
  } = forest;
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

  return (
    <>
      <div className="absolute inset-x-0 top-0 z-20 flex h-11 items-center border-b border-border bg-background/95 px-3 backdrop-blur [view-transition-name:wiki-mobile-bar] md:hidden">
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
        // tree on purpose: exposed as a button it would be a second control with
        // the same name as the X inside the drawer, so assistive tech would offer
        // two identical "Close wiki navigation" targets. A keyboard user closes with
        // Escape or that X; this exists for the thumb.
        <button
          type="button"
          aria-hidden="true"
          tabIndex={-1}
          onClick={closeMobile}
          className={`fixed inset-0 z-40 bg-black/50 md:hidden ${BACKDROP_ENTER}`}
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
            ? "fixed inset-y-0 left-0 z-50 block w-[min(20rem,calc(100vw-3rem))] shadow-2xl max-md:animate-in max-md:slide-in-from-left max-md:duration-200 max-md:ease-out"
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
        <NavLink
          href="/wiki/features"
          active={onFeatureMapRoute}
          title="What this app does, Feature by Feature, with the Pages and State charts behind each"
        >
          <LayoutGrid className="size-3.5 shrink-0" />
          <span className="flex-1 truncate">Feature map</span>
        </NavLink>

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
          href="/wiki/drift"
          active={onDriftRoute}
          title="Check whether each page's citations still match the current code"
        >
          <Activity className="size-3.5 shrink-0" />
          <span className="flex-1 truncate">
            Drift{" "}
            {/* Plain `text-muted-foreground`, not a /70 of it: muted already
                sits at 4.6:1 on the sidebar, and knocking it down takes this to
                2.9:1 — an axe finding on every route, since this rail is on
                all of them. */}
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
          {/* Consolidation is "surfaced on open": with no daemon to run it, the only
              way a due consolidation reaches the user is chrome that is on
              every route. The dot carries its own name — colour alone would
              say nothing to a screen reader, and nothing at all to a reader
              who has never seen this rail without it. */}
          {consolidationDue && (
            <span
              title="Consolidation due"
              className="size-1.5 shrink-0 rounded-full bg-amber-500 dark:bg-amber-400"
            >
              <span className="sr-only">Consolidation due</span>
            </span>
          )}
        </NavLink>

        <NavLink
          href="/wiki/ask"
          active={onAskRoute}
          title={`Ask a question that spans several pages — answers quote the wiki and link to its pages (${ASK_SHORTCUT_LABEL})`}
        >
          <MessageCircleQuestion className="size-3.5 shrink-0" />
          <span className="flex-1 truncate">Ask</span>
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

          {failed ? (
            <p role="status" className="mt-4 border-t border-border px-1 pt-3 text-xs text-muted-foreground">
              Freshness unavailable.{" "}
              <button type="button" className="font-medium underline" onClick={retry}>Retry freshness</button>
            </p>
          ) : <FreshnessLegend states={Object.values(driftBySlug)} />}
        </>
      )}
      </aside>
      <PageTitleHint key={currentSlug} sidebar={panelRef} />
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

/** Left-aligned view nav item with an active accent bar (Drift / Coverage). */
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
