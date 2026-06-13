"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useState } from "react";
import {
  Activity,
  CalendarClock,
  ChevronDown,
  ChevronRight,
  Search,
  Sparkles,
  Map as MapIcon,
  ArrowRight,
  Loader2,
  History,
} from "lucide-react";
import { OPEN_SEARCH_EVENT } from "./command-palette";
import type { PageSummary } from "@/lib/wiki/read";
import type { PageType } from "@/lib/wiki/schema";
import type { RefStatus } from "@/lib/drift";
import { GenerateModal } from "./generate-modal";
import type {
  OutlineStateSnapshot,
  OutlinePhase,
} from "@/components/wiki/plan/types";

const TYPE_GROUPS: { type: PageType; label: string }[] = [
  { type: "flow", label: "Flows" },
  { type: "overview", label: "Overview" },
  { type: "module", label: "Modules" },
  { type: "glossary", label: "Glossary" },
];

const PHASE_LABEL: Partial<Record<OutlinePhase, string>> = {
  surveying: "Surveying…",
  outlining: "Outlining…",
  review: "Awaiting review",
  batching: "Generating pages…",
};

/** Sidebar freshness dot per drift state. Unknown/pending stays neutral. */
const DOT_BY_STATE: Record<RefStatus, string> = {
  fresh: "bg-emerald-500",
  stale: "bg-amber-500",
  broken: "bg-rose-500",
  unknown: "bg-muted-foreground/30",
};

function PageLink({
  page,
  isSelected,
  state,
}: {
  page: PageSummary;
  isSelected: boolean;
  state: RefStatus | undefined;
}) {
  return (
    <Link
      href={`/wiki/${page.slug}`}
      className={`group flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-sm transition-colors ${
        isSelected
          ? "bg-primary/15 font-medium text-foreground"
          : "text-foreground/80 hover:bg-muted/60 hover:text-foreground"
      }`}
    >
      <span
        title={state ?? "checking…"}
        className={`size-1.5 shrink-0 rounded-full ${DOT_BY_STATE[state ?? "unknown"]}`}
      />
      <span className="flex-1 truncate">{page.title}</span>
    </Link>
  );
}

export function WikiSidebar({ pages }: { pages: PageSummary[] }) {
  const pathname = usePathname();
  const currentSlug = pathname?.startsWith("/wiki/")
    ? pathname.slice("/wiki/".length)
    : null;
  const onPlanRoute = pathname === "/wiki/plan";
  const onDriftRoute = pathname === "/wiki/drift";
  const onCatchupRoute = pathname === "/wiki/catchup";
  const [collapsed, setCollapsed] = useState<Set<PageType>>(new Set());
  const [generateOpen, setGenerateOpen] = useState(false);
  const [outlinePhase, setOutlinePhase] = useState<OutlinePhase>("idle");
  const [driftBySlug, setDriftBySlug] = useState<Record<string, RefStatus>>({});

  // "Check all" (ADR-0002): one rollup fetch paints every page's freshness
  // dot. Re-runs when the page set changes (e.g. after generation).
  useEffect(() => {
    let cancelled = false;
    fetch("/api/drift?all=1", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then((d: { pages: { slug: string; state: RefStatus }[] } | null) => {
        if (cancelled || !d) return;
        const map: Record<string, RefStatus> = {};
        for (const p of d.pages) map[p.slug] = p.state;
        setDriftBySlug(map);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pages.map((p) => p.slug).join(",")]);

  const recentPages = [...pages]
    .filter((p) => p.generatedAt)
    .sort((a, b) => (b.generatedAt! < a.generatedAt! ? -1 : 1))
    .slice(0, 4);

  // Light-touch poll of outline state so the "Plan pages" button can show
  // "Resume planning →" when something is in flight. 5s is enough — this is
  // navigational chrome, not the in-flight progress view.
  useEffect(() => {
    let cancelled = false;
    const tick = async () => {
      try {
        const res = await fetch("/api/outline/state", { cache: "no-store" });
        if (!res.ok) return;
        const data = (await res.json()) as OutlineStateSnapshot;
        if (!cancelled) setOutlinePhase(data.phase);
      } catch {
        // ignore
      }
    };
    void tick();
    const id = setInterval(tick, 5000);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, []);

  const toggle = (t: PageType) => {
    setCollapsed((s) => {
      const n = new Set(s);
      if (n.has(t)) n.delete(t);
      else n.add(t);
      return n;
    });
  };

  const planActive =
    outlinePhase !== "idle" && outlinePhase !== "summary" && outlinePhase !== "error";

  return (
    <aside className="hidden w-64 shrink-0 overflow-y-auto border-r border-border bg-muted/10 px-3 py-4 md:block">
      <button
        onClick={() => window.dispatchEvent(new CustomEvent(OPEN_SEARCH_EVENT))}
        className="mb-2 flex w-full items-center gap-2 rounded-md border border-border bg-background px-3 py-1.5 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
      >
        <Search className="size-3.5" />
        <span className="flex-1 text-left">Search…</span>
        <kbd className="rounded border border-border px-1 py-0.5 text-[10px]">
          Ctrl K
        </kbd>
      </button>

      <button
        onClick={() => setGenerateOpen(true)}
        className="mb-2 flex w-full items-center justify-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground shadow-sm transition-colors hover:bg-primary/90"
      >
        <Sparkles className="size-3.5" />
        New page
      </button>

      <Link
        href="/wiki/plan"
        className={`mb-2 flex w-full items-center justify-center gap-1.5 rounded-md border px-3 py-1.5 text-xs font-medium transition-colors ${
          onPlanRoute
            ? "border-primary bg-primary/10 text-foreground"
            : planActive
              ? "border-indigo-400 bg-indigo-50 text-indigo-900 hover:bg-indigo-100 dark:border-indigo-700 dark:bg-indigo-950/40 dark:text-indigo-100"
              : "border-border bg-background text-muted-foreground hover:bg-muted hover:text-foreground"
        }`}
      >
        {planActive ? (
          <Loader2 className="size-3.5 animate-spin text-indigo-600" />
        ) : (
          <MapIcon className="size-3.5" />
        )}
        {planActive ? (
          <>
            {PHASE_LABEL[outlinePhase] ?? "Planning…"}
            <ArrowRight className="size-3" />
          </>
        ) : (
          "Plan pages"
        )}
      </Link>

      <Link
        href="/wiki/catchup"
        className={`mb-2 flex w-full items-center justify-center gap-1.5 rounded-md border px-3 py-1.5 text-xs font-medium transition-colors ${
          onCatchupRoute
            ? "border-primary bg-primary/10 text-foreground"
            : "border-border bg-background text-muted-foreground hover:bg-muted hover:text-foreground"
        }`}
      >
        <CalendarClock className="size-3.5" />
        Catch up
      </Link>

      <Link
        href="/wiki/drift"
        className={`mb-3 flex w-full items-center justify-center gap-1.5 rounded-md border px-3 py-1.5 text-xs font-medium transition-colors ${
          onDriftRoute
            ? "border-primary bg-primary/10 text-foreground"
            : "border-border bg-background text-muted-foreground hover:bg-muted hover:text-foreground"
        }`}
      >
        <Activity className="size-3.5" />
        Drift
      </Link>

      <GenerateModal
        open={generateOpen}
        onClose={() => setGenerateOpen(false)}
      />

      {pages.length === 0 ? (
        <p className="px-2 text-xs text-muted-foreground">
          No pages in this project yet. Click <strong>Plan pages</strong> to propose a wiki, or{" "}
          <strong>New page</strong> to generate one ad-hoc.
        </p>
      ) : (
        <>
        {recentPages.length > 0 && (
          <section className="mb-3">
            <div className="flex items-center gap-1 px-1 py-1">
              <History className="size-3 text-muted-foreground" />
              <h2 className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                Recently changed
              </h2>
            </div>
            <ul className="mt-0.5 space-y-px">
              {recentPages.map((p) => (
                <li key={`recent-${p.slug}`}>
                  <PageLink
                    page={p}
                    isSelected={p.slug === currentSlug}
                    state={driftBySlug[p.slug]}
                  />
                </li>
              ))}
            </ul>
          </section>
        )}
        {TYPE_GROUPS.map((g) => {
          const groupPages = pages.filter((p) => p.type === g.type);
          if (groupPages.length === 0) return null;
          const isCollapsed = collapsed.has(g.type);
          return (
            <section key={g.type} className="mb-3">
              <button
                onClick={() => toggle(g.type)}
                className="flex w-full items-center gap-1 px-1 py-1 text-left"
              >
                {isCollapsed ? (
                  <ChevronRight className="size-3 text-muted-foreground" />
                ) : (
                  <ChevronDown className="size-3 text-muted-foreground" />
                )}
                <h2 className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                  {g.label}
                </h2>
              </button>
              {!isCollapsed && (
                <ul className="mt-0.5 space-y-px">
                  {groupPages.map((p) => (
                    <li key={p.slug}>
                      <PageLink
                        page={p}
                        isSelected={p.slug === currentSlug}
                        state={driftBySlug[p.slug]}
                      />
                    </li>
                  ))}
                </ul>
              )}
            </section>
          );
        })}
        </>
      )}
    </aside>
  );
}
