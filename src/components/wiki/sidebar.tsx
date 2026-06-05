"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useState } from "react";
import {
  ChevronDown,
  ChevronRight,
  Sparkles,
  Map as MapIcon,
  ArrowRight,
  Loader2,
} from "lucide-react";
import type { PageSummary } from "@/lib/wiki/read";
import type { PageType } from "@/lib/wiki/schema";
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

export function WikiSidebar({ pages }: { pages: PageSummary[] }) {
  const pathname = usePathname();
  const currentSlug = pathname?.startsWith("/wiki/")
    ? pathname.slice("/wiki/".length)
    : null;
  const onPlanRoute = pathname === "/wiki/plan";
  const [collapsed, setCollapsed] = useState<Set<PageType>>(new Set());
  const [generateOpen, setGenerateOpen] = useState(false);
  const [outlinePhase, setOutlinePhase] = useState<OutlinePhase>("idle");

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
        onClick={() => setGenerateOpen(true)}
        className="mb-2 flex w-full items-center justify-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground shadow-sm transition-colors hover:bg-primary/90"
      >
        <Sparkles className="size-3.5" />
        New page
      </button>

      <Link
        href="/wiki/plan"
        className={`mb-3 flex w-full items-center justify-center gap-1.5 rounded-md border px-3 py-1.5 text-xs font-medium transition-colors ${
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
        TYPE_GROUPS.map((g) => {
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
                  {groupPages.map((p) => {
                    const isSelected = p.slug === currentSlug;
                    return (
                      <li key={p.slug}>
                        <Link
                          href={`/wiki/${p.slug}`}
                          className={`group flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-sm transition-colors ${
                            isSelected
                              ? "bg-primary/15 font-medium text-foreground"
                              : "text-foreground/80 hover:bg-muted/60 hover:text-foreground"
                          }`}
                        >
                          <span className="size-1.5 shrink-0 rounded-full bg-emerald-500" />
                          <span className="flex-1 truncate">{p.title}</span>
                        </Link>
                      </li>
                    );
                  })}
                </ul>
              )}
            </section>
          );
        })
      )}
    </aside>
  );
}
