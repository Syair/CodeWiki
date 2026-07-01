"use client";

import { useState, useEffect, useRef } from "react";
import {
  ChevronDown,
  ChevronRight,
  AlertTriangle,
  ShieldAlert,
  Search,
  Settings,
  FileCode2,
  ExternalLink,
  X,
  List,
} from "lucide-react";
import {
  CitationProvider,
  type CitationRef,
  CrossLinkProvider,
} from "@/components/mdx";
import { VariantMDX } from "../../page-shape/variants/VariantMDX";
import {
  PAGES,
  CURRENT_PAGE_ID,
  GENERATED_AT_SHA,
  type PageNode,
} from "../_data";
import { findSource } from "../_mock-source";

const TYPE_GROUPS: { type: PageNode["type"]; label: string }[] = [
  { type: "flow", label: "Flows" },
  { type: "overview", label: "Overview" },
  { type: "module", label: "Modules" },
  { type: "glossary", label: "Glossary" },
];

const DRIFT_DOT: Record<PageNode["drift"], string> = {
  fresh: "bg-emerald-500",
  stale: "bg-amber-500",
  broken: "bg-red-500",
};

const TOC_ENTRIES = [
  "Sequence",
  "Subscription state machine",
  "How the user experiences it",
  "Key code",
  "What if the webhook never arrives?",
  "Related",
];

export function VariantC() {
  const [selectedId, setSelectedId] = useState(CURRENT_PAGE_ID);
  const [collapsed, setCollapsed] = useState<Set<PageNode["type"]>>(new Set());
  const [openCitation, setOpenCitation] = useState<CitationRef | null>(null);
  const [activeHeading, setActiveHeading] = useState<string>(TOC_ENTRIES[0]);
  const contentRef = useRef<HTMLDivElement>(null);

  const current = PAGES.find((p) => p.id === selectedId) ?? PAGES[0];

  const toggleGroup = (t: PageNode["type"]) => {
    setCollapsed((s) => {
      const n = new Set(s);
      if (n.has(t)) n.delete(t);
      else n.add(t);
      return n;
    });
  };

  const scrollToHeading = (text: string) => {
    if (!contentRef.current) return;
    const headings = contentRef.current.querySelectorAll("h2");
    for (const h of headings) {
      if (h.textContent?.trim() === text) {
        h.scrollIntoView({ behavior: "smooth", block: "start" });
        setActiveHeading(text);
        return;
      }
    }
  };

  // Track active heading on scroll
  useEffect(() => {
    if (!contentRef.current) return;
    const container = contentRef.current.parentElement;
    if (!container) return;
    const headings = Array.from(
      contentRef.current.querySelectorAll("h2"),
    ).filter((h) =>
      TOC_ENTRIES.some((e) => e === h.textContent?.trim()),
    );
    const observer = new IntersectionObserver(
      (entries) => {
        const visible = entries
          .filter((e) => e.isIntersecting)
          .sort(
            (a, b) =>
              a.boundingClientRect.top - b.boundingClientRect.top,
          );
        if (visible.length > 0) {
          const text = visible[0].target.textContent?.trim();
          if (text) setActiveHeading(text);
        }
      },
      {
        root: container,
        rootMargin: "0px 0px -70% 0px",
        threshold: 0,
      },
    );
    headings.forEach((h) => observer.observe(h));
    return () => observer.disconnect();
  }, [selectedId]);

  return (
    <CitationProvider value={{ onOpen: setOpenCitation }}>
      <CrossLinkProvider
        value={{
          onNavigate: ({ page }) => {
            const target = PAGES.find((p) => p.title === page);
            if (target) setSelectedId(target.id);
          },
        }}
      >
        <div className="flex h-screen flex-col">
          {/* Top nav */}
          <header className="flex items-center gap-4 border-b border-border bg-background px-6 py-2.5">
            <div className="flex items-center gap-2">
              <div className="size-5 rounded bg-primary" />
              <span className="text-sm font-semibold">CodeWiki</span>
              <span className="text-xs text-muted-foreground">·</span>
              <span className="font-mono text-xs text-muted-foreground">
                BillingApp
              </span>
            </div>
            <div className="ml-8 flex max-w-xl flex-1 items-center gap-2 rounded-md border border-border bg-muted/30 px-2.5 py-1">
              <Search className="size-3.5 text-muted-foreground" />
              <input
                placeholder="Search wiki…"
                className="flex-1 bg-transparent text-xs outline-none placeholder:text-muted-foreground"
              />
              <kbd className="rounded border border-border bg-background px-1 font-mono text-[10px] text-muted-foreground">
                ⌘K
              </kbd>
            </div>
            <button className="ml-auto rounded p-1.5 hover:bg-muted">
              <Settings className="size-4 text-muted-foreground" />
            </button>
          </header>

          <div className="flex min-h-0 flex-1">
            {/* Left sidebar */}
            <aside className="w-64 shrink-0 overflow-y-auto border-r border-border bg-muted/10 px-3 py-4">
              {TYPE_GROUPS.map((g) => {
                const groupPages = PAGES.filter((p) => p.type === g.type);
                if (groupPages.length === 0) return null;
                const isCollapsed = collapsed.has(g.type);
                return (
                  <section key={g.type} className="mb-3">
                    <button
                      onClick={() => toggleGroup(g.type)}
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
                          const isSelected = p.id === selectedId;
                          return (
                            <li key={p.id}>
                              <button
                                onClick={() => setSelectedId(p.id)}
                                className={`group flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-sm transition-colors ${
                                  isSelected
                                    ? "bg-primary/15 font-medium text-foreground"
                                    : "text-foreground/80 hover:bg-muted/60 hover:text-foreground"
                                } ${p.drift === "broken" ? "text-muted-foreground/60" : ""}`}
                              >
                                <span
                                  className={`size-1.5 shrink-0 rounded-full ${DRIFT_DOT[p.drift]}`}
                                />
                                <span className="flex-1 truncate">
                                  {p.title}
                                </span>
                              </button>
                            </li>
                          );
                        })}
                      </ul>
                    )}
                  </section>
                );
              })}
            </aside>

            {/* Content */}
            <main className="flex min-w-0 flex-1 overflow-y-auto">
              <div ref={contentRef} className="min-w-0 flex-1">
                {current.drift !== "fresh" && (
                  <div
                    className={`flex items-center gap-2 border-b px-8 py-2 text-xs ${
                      current.drift === "stale"
                        ? "border-amber-200 bg-amber-50/60 text-amber-900 dark:border-amber-900 dark:bg-amber-950/30 dark:text-amber-100"
                        : "border-red-200 bg-red-50/60 text-red-900 dark:border-red-900 dark:bg-red-950/30 dark:text-red-100"
                    }`}
                  >
                    {current.drift === "stale" ? (
                      <AlertTriangle className="size-3.5" />
                    ) : (
                      <ShieldAlert className="size-3.5" />
                    )}
                    <span>{current.staleReason}</span>
                    <button className="ml-auto rounded border border-current/30 px-2 py-0.5 font-medium hover:bg-current/10">
                      {current.drift === "stale" ? "Regenerate" : "Investigate"}
                    </button>
                  </div>
                )}
                {selectedId === CURRENT_PAGE_ID ? (
                  <VariantMDX />
                ) : (
                  <div className="flex h-full items-center justify-center px-8 text-sm text-muted-foreground">
                    {current.title} would render here.
                  </div>
                )}
              </div>

              {/* Right TOC */}
              <aside className="hidden w-56 shrink-0 border-l border-border bg-background px-4 py-6 lg:block">
                <div className="sticky top-0">
                  <p className="flex items-center gap-1.5 pb-2 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                    <List className="size-3" />
                    On this page
                  </p>
                  <ul className="border-l border-border">
                    {TOC_ENTRIES.map((e) => {
                      const isActive = activeHeading === e;
                      return (
                        <li key={e}>
                          <button
                            onClick={() => scrollToHeading(e)}
                            className={`block w-full border-l-2 px-3 py-1 text-left text-xs transition-colors ${
                              isActive
                                ? "-ml-px border-primary font-medium text-foreground"
                                : "-ml-px border-transparent text-muted-foreground hover:text-foreground"
                            }`}
                          >
                            {e}
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                  <div className="mt-6 border-t border-border pt-4">
                    <p className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                      Page info
                    </p>
                    <dl className="mt-2 space-y-1 text-[11px]">
                      <div className="flex justify-between">
                        <dt className="text-muted-foreground">Type</dt>
                        <dd className="capitalize">{current.type}</dd>
                      </div>
                      <div className="flex justify-between">
                        <dt className="text-muted-foreground">Generated</dt>
                        <dd className="font-mono">{GENERATED_AT_SHA}</dd>
                      </div>
                      <div className="flex justify-between">
                        <dt className="text-muted-foreground">State</dt>
                        <dd
                          className={
                            current.drift === "fresh"
                              ? "text-emerald-700 dark:text-emerald-400"
                              : current.drift === "stale"
                                ? "text-amber-700 dark:text-amber-400"
                                : "text-red-700 dark:text-red-400"
                          }
                        >
                          {current.drift}
                        </dd>
                      </div>
                    </dl>
                  </div>
                </div>
              </aside>
            </main>
          </div>

          {/* Citation MODAL */}
          {openCitation && (
            <>
              <div
                className="fixed inset-0 z-40 bg-black/50"
                onClick={() => setOpenCitation(null)}
              />
              <div className="fixed inset-0 z-50 flex items-center justify-center p-6">
                <div className="flex max-h-[80vh] w-full max-w-2xl flex-col overflow-hidden rounded-xl border border-border bg-background shadow-2xl">
                  <header className="flex items-center gap-3 border-b border-border bg-muted/30 px-5 py-3">
                    <FileCode2 className="size-4 text-muted-foreground" />
                    <div className="min-w-0 flex-1">
                      <p className="truncate font-mono text-xs text-muted-foreground">
                        {openCitation.path}
                      </p>
                      {openCitation.symbol && (
                        <p className="truncate font-mono text-sm font-medium text-primary">
                          {openCitation.symbol}
                        </p>
                      )}
                    </div>
                    <button
                      className="flex items-center gap-1.5 rounded border border-border px-2 py-1 text-xs hover:bg-muted"
                      onClick={() =>
                        alert("Would open the file in your editor.")
                      }
                    >
                      <ExternalLink className="size-3" />
                      Open in editor
                    </button>
                    <button
                      className="rounded p-1 hover:bg-muted"
                      onClick={() => setOpenCitation(null)}
                      aria-label="Close"
                    >
                      <X className="size-4 text-muted-foreground" />
                    </button>
                  </header>
                  <div className="flex-1 overflow-y-auto">
                    <ModalSourceView target={openCitation} />
                  </div>
                </div>
              </div>
            </>
          )}
        </div>
      </CrossLinkProvider>
    </CitationProvider>
  );
}

function ModalSourceView({ target }: { target: CitationRef }) {
  const src = findSource(target.path, target.symbol);
  if (!src) {
    return (
      <div className="p-6 text-sm text-muted-foreground">
        No mock source for{" "}
        <code className="font-mono">
          {target.path}
          {target.symbol ? `#${target.symbol}` : ""}
        </code>
        .
      </div>
    );
  }
  const lines = src.body.split("\n");
  return (
    <pre className="p-5 text-xs leading-relaxed">
      {lines.map((line, i) => (
        <div key={i} className="flex">
          <span className="mr-4 inline-block w-8 shrink-0 text-right text-muted-foreground/50 select-none">
            {src.startLine + i}
          </span>
          <code className="flex-1 font-mono">{line || " "}</code>
        </div>
      ))}
    </pre>
  );
}
