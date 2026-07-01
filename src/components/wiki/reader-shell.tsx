"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import {
  List,
  FileCode2,
  ExternalLink,
  X,
  Loader2,
  RefreshCw,
  AlertTriangle,
  Unlink,
  ChevronDown,
  Link2,
  Sparkles,
  FolderTree,
  GitMerge,
} from "lucide-react";
import {
  CitationProvider,
  CrossLinkProvider,
  type CitationRef,
} from "@/components/mdx";
import type { PageSummary } from "@/lib/wiki/read";
import type { Frontmatter, Reference } from "@/lib/wiki/schema";
import type { DriftReport, RefDrift, RefStatus } from "@/lib/drift";
import type { RelatedPageView } from "@/lib/wiki/related";
import { Button, buttonVariants } from "@/components/ui/button";
import { RegenerateModal } from "./regenerate-modal";
import { OrganizeModal } from "./organize-modal";
import { AreaDetailPanel } from "./area-detail-panel";
import { RepairPanel } from "./repair-panel";
import { SelectionToolbar } from "./selection-toolbar";
import { SCROLL_HEADING_EVENT } from "./command-palette";

type SourceResponse = {
  path: string;
  symbol: string | null;
  symbolLine: number | null;
  startLine: number;
  endLine: number;
  totalLines: number;
  truncated: boolean;
  body: string;
  /** Per-line Shiki HTML, or null when the language isn't highlightable. */
  linesHtml: string[] | null;
  /** Reverse index: other pages citing this file. */
  citedBy: { slug: string; title: string }[];
};

type Props = {
  slug: string;
  frontmatter: Frontmatter;
  tocEntries: string[];
  pages: PageSummary[];
  /** Short SHA at HEAD when the page was server-rendered, or null if the
   *  target isn't a git repo. Drives the Regenerate confirm dialog. */
  currentHeadSha: string | null;
  /** Per-reference drift computed server-side at view time (ADR-0002).
   *  Null when the check itself failed — rendered as "unknown". */
  drift: DriftReport | null;
  /** Top related pages by source overlap + cross-link (ADR-0018, COD-18). */
  related: RelatedPageView[];
  children: React.ReactNode;
};

export function ReaderShell({
  slug,
  frontmatter,
  tocEntries,
  pages,
  currentHeadSha,
  drift,
  related,
  children,
}: Props) {
  const router = useRouter();
  const [openCitation, setOpenCitation] = useState<CitationRef | null>(null);
  const [regenOpen, setRegenOpen] = useState(false);
  const [organizeMode, setOrganizeMode] = useState<null | "move" | "merge">(null);
  const [activeHeading, setActiveHeading] = useState<string>(
    tocEntries[0] ?? "",
  );
  const contentRef = useRef<HTMLDivElement>(null);

  const slugById = new Map(
    pages.flatMap((p) => (p.id ? [[p.id, p.slug] as const] : [])),
  );
  const titleToSlug = new Map(pages.map((p) => [p.title, p.slug]));

  // Id-first with a title fallback (ADR-0013) — same rule as resolveCrossLink,
  // so a bound link survives its target being retitled on regen.
  const navigateToLink = ({ id, page }: { id?: string; page: string }) => {
    const target = (id ? slugById.get(id) : undefined) ?? titleToSlug.get(page);
    if (target && target !== slug) router.push(`/wiki/${target}`);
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

  // Search palette deep-links to a heading: cross-page via the `?h=` query
  // param (we remount on slug change), same-page via the scroll event (we
  // never remount, so the param alone wouldn't re-trigger anything).
  useEffect(() => {
    const param = new URLSearchParams(window.location.search).get("h");
    if (param) scrollToHeading(param);
    const onScrollTo = (e: Event) => {
      const heading = (e as CustomEvent<string>).detail;
      if (heading) scrollToHeading(heading);
    };
    window.addEventListener(SCROLL_HEADING_EVENT, onScrollTo);
    return () => window.removeEventListener(SCROLL_HEADING_EVENT, onScrollTo);
  }, [slug]);

  // Track active heading on scroll.
  useEffect(() => {
    if (!contentRef.current || tocEntries.length === 0) return;
    const container = contentRef.current.closest(
      "[data-scroll-container]",
    ) as HTMLElement | null;
    if (!container) return;
    const headings = Array.from(
      contentRef.current.querySelectorAll("h2"),
    ).filter((h) =>
      tocEntries.some((e) => e === h.textContent?.trim()),
    );
    if (headings.length === 0) return;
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
  }, [slug, tocEntries]);

  // Esc closes the citation modal.
  useEffect(() => {
    if (!openCitation) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpenCitation(null);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [openCitation]);

  return (
    <CitationProvider value={{ onOpen: setOpenCitation }}>
      <CrossLinkProvider value={{ onNavigate: navigateToLink }}>
        <div
          data-scroll-container
          className="flex min-h-0 min-w-0 flex-1 overflow-y-auto"
        >
          <div className="min-w-0 flex-1">
            <article
              ref={contentRef}
              className="mx-auto max-w-3xl px-8 pb-24 pt-10"
            >
              {drift && (drift.state === "stale" || drift.state === "broken") && (
                <DriftBanner
                  slug={slug}
                  drift={drift}
                  generatedAtSha={frontmatter.generated_at_sha}
                  onRegenerate={() => setRegenOpen(true)}
                  onOpenRef={setOpenCitation}
                />
              )}
              <div className="mb-2 flex items-center gap-2">
                <span className="rounded bg-indigo-100 px-2 py-0.5 text-[10px] font-medium uppercase tracking-wider text-indigo-900 dark:bg-indigo-950 dark:text-indigo-100">
                  {frontmatter.type}
                </span>
                <span className="font-mono text-xs text-muted-foreground">
                  .codewiki/{slug}.mdx
                </span>
              </div>
              <h1 className="text-3xl font-semibold tracking-tight">
                {frontmatter.title}
              </h1>
              <div className="mt-3 flex flex-wrap items-center gap-x-2 gap-y-1.5 text-xs">
                {/* Freshness is the product's headline signal — surface it
                    here next to the title, not only in the right rail. */}
                <span
                  className={`inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 font-medium capitalize ${STATE_BADGE[drift?.state ?? "unknown"]}`}
                >
                  <span
                    className={`size-1.5 rounded-full ${STATE_DOT[drift?.state ?? "unknown"]}`}
                  />
                  {drift?.state ?? "unknown"}
                </span>
                <span className="inline-flex items-center gap-1.5 rounded-full bg-muted px-2 py-0.5 text-muted-foreground">
                  <FileCode2 className="size-3" />
                  {frontmatter.references.length} reference
                  {frontmatter.references.length === 1 ? "" : "s"}
                </span>
                <span className="inline-flex items-center gap-1.5 rounded-full bg-muted px-2 py-0.5 font-mono text-muted-foreground">
                  {frontmatter.generated_at_sha}
                </span>
                {frontmatter.generated_by && (
                  <span className="text-muted-foreground/70">
                    by{" "}
                    <span className="font-mono">
                      {frontmatter.generated_by.agent_id}
                    </span>
                    {frontmatter.generated_by.version && (
                      <> ({frontmatter.generated_by.version})</>
                    )}
                  </span>
                )}
              </div>
              {frontmatter.type === "overview" && (
                <AreaDetailPanel slug={slug} />
              )}
              <div className="prose-content mt-8">{children}</div>
            </article>
          </div>

          {/* `self-start` keeps the rail at its content height (not stretched
              by the flex row) so `sticky` has room to travel as the article
              column scrolls; it scrolls internally only if taller than the
              viewport. */}
          <aside className="sticky top-0 hidden max-h-[calc(100vh-3.25rem)] w-56 shrink-0 self-start overflow-y-auto px-4 py-10 lg:block">
            <div>
              <p className="flex items-center gap-1.5 pb-2 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                <List className="size-3" />
                On this page
              </p>
              {tocEntries.length > 0 ? (
                <ul className="border-l border-border">
                  {tocEntries.map((e) => {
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
              ) : (
                <p className="text-[11px] text-muted-foreground/80">
                  No headings on this page.
                </p>
              )}
              {related.length > 0 && (
                <RelatedRail
                  related={related}
                  onNavigate={(s) => router.push(`/wiki/${s}`)}
                />
              )}
              <div className="mt-6 border-t border-border pt-4">
                {/* Type and freshness now live in the masthead; the rail keeps
                    the git delta (generated → HEAD) that only it shows. */}
                <p className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                  Version
                </p>
                <dl className="mt-2 space-y-1 text-[11px]">
                  <div className="flex justify-between">
                    <dt className="text-muted-foreground">Generated</dt>
                    <dd className="font-mono">
                      {frontmatter.generated_at_sha}
                    </dd>
                  </div>
                  {currentHeadSha && (
                    <div className="flex justify-between">
                      <dt className="text-muted-foreground">HEAD</dt>
                      <dd
                        className={`font-mono ${
                          currentHeadSha !== frontmatter.generated_at_sha
                            ? "text-amber-700 dark:text-amber-400"
                            : ""
                        }`}
                      >
                        {currentHeadSha}
                      </dd>
                    </div>
                  )}
                </dl>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => setRegenOpen(true)}
                  className="mt-3 w-full"
                >
                  <RefreshCw className="size-3" />
                  Regenerate
                </Button>

                {/* Manual consolidation (ADR-0015): re-file or merge this page
                    by hand, for cases the auto-detector won't surface (e.g. an
                    orphan from a regen). Applies via /api/consolidate. */}
                <p className="mt-5 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                  Structure
                </p>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => setOrganizeMode("move")}
                  className="mt-2 w-full"
                >
                  <FolderTree className="size-3" />
                  Move under…
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => setOrganizeMode("merge")}
                  className="mt-1.5 w-full"
                >
                  <GitMerge className="size-3" />
                  Merge into…
                </Button>
              </div>
            </div>
          </aside>
        </div>

        <SelectionToolbar contentRef={contentRef} parentId={frontmatter.id ?? null} />

        {openCitation && (
          <CitationModal
            target={openCitation}
            fromSlug={slug}
            onClose={() => setOpenCitation(null)}
          />
        )}

        <RegenerateModal
          open={regenOpen}
          onClose={() => setRegenOpen(false)}
          slug={slug}
          title={frontmatter.title}
          currentSha={frontmatter.generated_at_sha}
          headSha={currentHeadSha}
        />

        {organizeMode !== null && (
          <OrganizeModal
            key={organizeMode}
            open
            mode={organizeMode}
            onClose={() => setOrganizeMode(null)}
            pageId={frontmatter.id ?? null}
            slug={slug}
            title={frontmatter.title}
            currentParentId={frontmatter.parent ?? null}
            pages={pages}
            onReparented={() => {
              setOrganizeMode(null);
              router.refresh();
            }}
            onMerged={(keepSlug) => {
              setOrganizeMode(null);
              router.push(`/wiki/${keepSlug}`);
            }}
          />
        )}
      </CrossLinkProvider>
    </CitationProvider>
  );
}

/**
 * "Related pages" rail (ADR-0018, COD-18): the top pages that cite the same
 * code as the one being read, plus any cross-linked neighbour that also
 * overlaps. Each row self-explains *why* it's related — a "linked" chip when a
 * cross-link joins them, and the strongest shared **citation unit** (a symbol,
 * with a file-name fallback) — so the relatedness is legible, not a black-box
 * score. Overlap is what surfaces a candidate; the link is an annotation and a
 * ranking bonus, never the sole reason a page appears here (a purely-linked
 * page with no shared code won't show).
 */
function RelatedRail({
  related,
  onNavigate,
}: {
  related: RelatedPageView[];
  onNavigate: (slug: string) => void;
}) {
  return (
    <div className="mt-6 border-t border-border pt-4">
      <p className="flex items-center gap-1.5 pb-2 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
        <Sparkles className="size-3" />
        Related pages
      </p>
      <ul className="-mx-1.5 space-y-0.5">
        {related.map((r) => {
          const topName = r.sharedUnits[0] ? unitLabel(r.sharedUnits[0]) : null;
          const extra = r.sharedUnits.length - 1;
          return (
            <li key={r.pageId}>
              <button
                onClick={() => onNavigate(r.slug)}
                className="group block w-full rounded-md px-1.5 py-1.5 text-left transition-colors hover:bg-muted/60"
                title={relatedReason(r)}
              >
                <span className="block truncate text-xs font-medium text-foreground group-hover:text-primary">
                  {r.title}
                </span>
                <span className="mt-1 flex flex-wrap items-center gap-1 text-[10px]">
                  {r.linked && (
                    <span className="inline-flex items-center gap-0.5 rounded-full bg-indigo-100 px-1.5 py-px font-medium text-indigo-900 dark:bg-indigo-950 dark:text-indigo-100">
                      <Link2 className="size-2.5" />
                      linked
                    </span>
                  )}
                  {topName && (
                    <span className="inline-flex min-w-0 items-center gap-1 rounded-full bg-muted px-1.5 py-px text-muted-foreground">
                      <span className="opacity-70">shares</span>
                      <span className="truncate font-mono text-foreground/80">
                        {topName}
                      </span>
                      {extra > 0 && <span className="opacity-70">+{extra}</span>}
                    </span>
                  )}
                </span>
              </button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/**
 * Short label for a citation unit (ADR-0019): the symbol name for a
 * `path#symbol` unit, `file:start-end` for a line range, the basename for a
 * whole-file unit. The shown reason then matches the symbol-level signal.
 */
function unitLabel(unit: string): string {
  const i = unit.lastIndexOf("#");
  if (i === -1) return unit.split("/").pop() ?? unit; // whole file → basename
  const frag = unit.slice(i + 1);
  if (/^L\d+-\d+$/.test(frag)) {
    const base = unit.slice(0, i).split("/").pop() ?? unit.slice(0, i);
    return `${base}:${frag.slice(1)}`; // line range → file:start-end
  }
  return frag; // symbol name
}

/** Full, plain-English relatedness explanation for a row's hover title. */
function relatedReason(r: RelatedPageView): string {
  const parts: string[] = [];
  if (r.linked) parts.push("Cross-linked");
  if (r.sharedUnits.length > 0) parts.push(`Shares ${r.sharedUnits.join(", ")}`);
  return parts.join(" · ");
}

const STATE_DOT: Record<RefStatus, string> = {
  fresh: "bg-emerald-500",
  stale: "bg-amber-500",
  broken: "bg-rose-500",
  unknown: "bg-muted-foreground/50",
};

const STATE_BADGE: Record<RefStatus, string> = {
  fresh:
    "bg-emerald-100 text-emerald-900 dark:bg-emerald-950 dark:text-emerald-100",
  stale: "bg-amber-100 text-amber-900 dark:bg-amber-950 dark:text-amber-100",
  broken: "bg-rose-100 text-rose-900 dark:bg-rose-950 dark:text-rose-100",
  unknown: "bg-muted text-muted-foreground",
};

function refToCitation(ref: Reference): CitationRef {
  if (ref.kind === "symbol") return { path: ref.path, symbol: ref.symbol };
  if (ref.kind === "lines") return { path: ref.path, lines: ref.lines };
  return { path: ref.path };
}

function refLabel(ref: Reference): string {
  if (ref.kind === "symbol") return `${ref.path} # ${ref.symbol}`;
  if (ref.kind === "lines") return `${ref.path}:${ref.lines[0]}-${ref.lines[1]}`;
  return ref.path;
}

/**
 * Freshness banner (CONTEXT.md "Freshness"). Stale keeps every symbol
 * resolvable, so the action is [Regenerate]; Broken means regeneration would
 * have nothing to anchor on, so the action is [Investigate] — an expandable
 * per-reference list where each row opens the cited source, plus the repair
 * panel proposing new anchors for the references that no longer resolve.
 */
function DriftBanner({
  slug,
  drift,
  generatedAtSha,
  onRegenerate,
  onOpenRef,
}: {
  slug: string;
  drift: DriftReport;
  generatedAtSha: string;
  onRegenerate: () => void;
  onOpenRef: (ref: CitationRef) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const broken = drift.refs.filter((r) => r.status === "broken");
  const stale = drift.refs.filter((r) => r.status === "stale");
  const unknown = drift.refs.filter((r) => r.status === "unknown");
  const fresh = drift.refs.filter((r) => r.status === "fresh");
  const isBroken = drift.state === "broken";

  const tone = isBroken
    ? "border-rose-300 bg-rose-50 text-rose-900 dark:border-rose-900 dark:bg-rose-950/40 dark:text-rose-100"
    : "border-amber-300 bg-amber-50 text-amber-900 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-100";

  const summary = isBroken
    ? `${broken.length} cited reference${broken.length === 1 ? "" : "s"} no longer resolve${broken.length === 1 ? "s" : ""}${
        stale.length > 0 ? ` (and ${stale.length} more changed)` : ""
      }.`
    : `${stale.length} cited reference${stale.length === 1 ? "" : "s"} changed since `;

  return (
    <div className={`mb-6 rounded-lg border px-4 py-3 text-sm ${tone}`}>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <span className="flex size-7 shrink-0 items-center justify-center rounded-full bg-current/10">
          {isBroken ? (
            <Unlink className="size-4" />
          ) : (
            <AlertTriangle className="size-4" />
          )}
        </span>
        <p className="min-w-0 flex-1">
          {summary}
          {!isBroken && <span className="font-mono">{generatedAtSha}</span>}
          {!isBroken && "."}
        </p>
        {!isBroken && (
          <Button variant="outline" size="sm" onClick={onRegenerate}>
            <RefreshCw className="size-3" />
            Regenerate
          </Button>
        )}
        <Button
          variant={isBroken ? "outline" : "ghost"}
          size="sm"
          onClick={() => setExpanded((v) => !v)}
        >
          {isBroken ? "Investigate" : "Details"}
          <ChevronDown
            className={`size-3 transition-transform ${expanded ? "rotate-180" : ""}`}
          />
        </Button>
      </div>
      {expanded && (
        <div className="mt-3 space-y-4 border-t border-current/15 pt-3">
          {broken.length > 0 && (
            <RefGroup
              label="Broken"
              hint="the cited code no longer resolves — click to see where it last lived"
              dotClass={STATE_DOT.broken}
              refs={broken}
              onOpenRef={onOpenRef}
            />
          )}
          {stale.length > 0 && (
            <RefGroup
              label="Changed"
              hint="still resolves, but the code moved or changed since generation"
              dotClass={STATE_DOT.stale}
              refs={stale}
              onOpenRef={onOpenRef}
            />
          )}
          {unknown.length > 0 && (
            <RefGroup
              label="Unknown"
              hint="couldn't be checked against the current tree"
              dotClass={STATE_DOT.unknown}
              refs={unknown}
              onOpenRef={onOpenRef}
            />
          )}
          {fresh.length > 0 && (
            <p className="text-[11px] opacity-70">
              {fresh.length} other reference{fresh.length === 1 ? "" : "s"} still
              resolve{fresh.length === 1 ? "s" : ""} cleanly.
            </p>
          )}
          {isBroken && <RepairPanel slug={slug} />}
        </div>
      )}
    </div>
  );
}

/**
 * One status bucket inside the expanded drift banner. The header carries the
 * count and a plain-English meaning so the rows below don't have to repeat it;
 * each row opens the cited source.
 */
function RefGroup({
  label,
  hint,
  dotClass,
  refs,
  onOpenRef,
}: {
  label: string;
  hint: string;
  dotClass: string;
  refs: RefDrift[];
  onOpenRef: (ref: CitationRef) => void;
}) {
  return (
    <div>
      <p className="flex flex-wrap items-baseline gap-x-1.5 text-[11px] font-semibold uppercase tracking-wider">
        <span className={`size-1.5 self-center rounded-full ${dotClass}`} />
        {label}
        <span className="opacity-60">· {refs.length}</span>
        <span className="font-normal normal-case tracking-normal opacity-70">
          — {hint}
        </span>
      </p>
      <ul className="mt-1.5 space-y-1 pl-3">
        {refs.map((r, i) => (
          <li key={i}>
            <button
              onClick={() => onOpenRef(refToCitation(r.ref))}
              className="block max-w-full truncate text-left font-mono text-xs hover:underline"
              title={`Open source · ${refLabel(r.ref)}`}
            >
              {refLabel(r.ref)}
            </button>
            <p className="text-[11px] opacity-75">{r.reason}</p>
          </li>
        ))}
      </ul>
    </div>
  );
}

function CitationModal({
  target,
  fromSlug,
  onClose,
}: {
  target: CitationRef;
  fromSlug: string;
  onClose: () => void;
}) {
  const router = useRouter();
  const [state, setState] = useState<
    | { kind: "loading" }
    | { kind: "ok"; data: SourceResponse }
    | { kind: "error"; message: string }
  >({ kind: "loading" });

  useEffect(() => {
    const params = new URLSearchParams({ path: target.path, from: fromSlug });
    if (target.symbol) params.set("symbol", target.symbol);
    if (target.lines) params.set("lines", `${target.lines[0]}-${target.lines[1]}`);
    let cancelled = false;
    // Reset to loading on target change. setState inside an effect is the
    // React 19 lint rule's "don't do this" flag, but the alternative (re-
    // keying the component on target change) is a heavier ask of the parent
    // for the same outcome here.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setState({ kind: "loading" });
    fetch(`/api/source?${params.toString()}`)
      .then(async (r) => {
        if (cancelled) return;
        if (!r.ok) {
          setState({ kind: "error", message: await r.text() });
          return;
        }
        setState({ kind: "ok", data: (await r.json()) as SourceResponse });
      })
      .catch((err) => {
        if (!cancelled) setState({ kind: "error", message: String(err) });
      });
    return () => {
      cancelled = true;
    };
  }, [target.path, target.symbol, target.lines, fromSlug]);

  return (
    <>
      <div
        className="fixed inset-0 z-40 bg-black/50"
        onClick={onClose}
      />
      <div className="fixed inset-0 z-50 flex items-center justify-center p-6">
        <div className="flex max-h-[80vh] w-full max-w-3xl flex-col overflow-hidden rounded-xl border border-border bg-popover shadow-2xl">
          <header className="flex items-center gap-3 border-b border-border bg-muted/30 px-5 py-3">
            <span className="flex size-8 shrink-0 items-center justify-center rounded-md bg-primary/10 text-primary">
              <FileCode2 className="size-4" />
            </span>
            <div className="min-w-0 flex-1">
              <p className="truncate font-mono text-xs text-muted-foreground">
                {target.path}
              </p>
              {target.symbol && (
                <p className="truncate font-mono text-sm font-medium text-primary">
                  {target.symbol}
                </p>
              )}
              {target.lines && (
                <p className="truncate font-mono text-xs text-primary">
                  lines {target.lines[0]}–{target.lines[1]}
                </p>
              )}
            </div>
            <Button
              variant="ghost"
              size="icon-sm"
              onClick={onClose}
              aria-label="Close"
            >
              <X className="size-4" />
            </Button>
          </header>
          <div className="flex-1 overflow-y-auto">
            {state.kind === "loading" && (
              <div className="flex h-32 items-center justify-center text-xs text-muted-foreground">
                <Loader2 className="mr-2 size-3.5 animate-spin" />
                Loading source…
              </div>
            )}
            {state.kind === "error" && (
              <div className="p-6 text-sm text-destructive">
                Could not read this file: {state.message}
              </div>
            )}
            {state.kind === "ok" && <SourceView data={state.data} />}
          </div>
          {state.kind === "ok" && (
            <footer className="border-t border-border bg-muted/20 px-5 py-2 text-[11px] text-muted-foreground">
              <div className="flex items-center justify-between gap-3">
                <span className="font-mono">
                  lines {state.data.startLine}–{state.data.endLine} of{" "}
                  {state.data.totalLines}
                  {state.data.truncated && " (truncated)"}
                </span>
                <a
                  className={buttonVariants({ variant: "outline", size: "sm" })}
                  href={`vscode://file/${target.path}${
                    state.data.symbolLine ? `:${state.data.symbolLine}` : ""
                  }`}
                >
                  <ExternalLink className="size-3" />
                  Open in editor
                </a>
              </div>
              {state.data.citedBy.length > 0 && (
                <p className="mt-1.5 truncate">
                  Also cited by:{" "}
                  {state.data.citedBy.map((p, i) => (
                    <span key={p.slug}>
                      {i > 0 && ", "}
                      <button
                        className="underline underline-offset-2 hover:text-foreground"
                        onClick={() => {
                          onClose();
                          router.push(`/wiki/${p.slug}`);
                        }}
                      >
                        {p.title}
                      </button>
                    </span>
                  ))}
                </p>
              )}
            </footer>
          )}
        </div>
      </div>
    </>
  );
}

function SourceView({ data }: { data: SourceResponse }) {
  const lines = data.body.split("\n");
  // Shiki output is per-line HTML built server-side from token colors only
  // (see /api/source) — safe to inject, falls back to plain text.
  const html = data.linesHtml && data.linesHtml.length === lines.length
    ? data.linesHtml
    : null;
  return (
    <pre className="p-5 text-xs leading-relaxed">
      {lines.map((line, i) => {
        const lineNo = data.startLine + i;
        // Mark the line the cited symbol resolves to, so the eye lands on the
        // relevant code instead of the top of the window. Full-bleed via -mx-5
        // to escape the <pre> padding, then realign with matching pl/pr.
        const isSymbol = data.symbolLine != null && lineNo === data.symbolLine;
        return (
          <div
            key={i}
            className={`flex ${
              isSymbol
                ? "-mx-5 border-l-2 border-primary bg-primary/[0.07] pr-5 pl-[18px]"
                : ""
            }`}
          >
            <span
              className={`mr-4 inline-block w-10 shrink-0 text-right select-none ${
                isSymbol ? "font-medium text-primary" : "text-muted-foreground/50"
              }`}
            >
              {lineNo}
            </span>
            {html ? (
              <code
                className="flex-1 font-mono whitespace-pre"
                dangerouslySetInnerHTML={{ __html: html[i] || " " }}
              />
            ) : (
              <code className="flex-1 font-mono whitespace-pre">{line || " "}</code>
            )}
          </div>
        );
      })}
    </pre>
  );
}
