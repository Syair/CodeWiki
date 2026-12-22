"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import {
  List,
  FileCode2,
  RefreshCw,
  FolderTree,
  GitMerge,
  Boxes,
} from "lucide-react";
import {
  CitationProvider,
  CrossLinkProvider,
  type CitationRef,
} from "@/components/mdx";
import type { PageSummary } from "@/lib/wiki/store/read";
import type { Frontmatter } from "@/lib/wiki/page/schema";
import { roleOf } from "@/lib/wiki/page/schema";
import type { RelatedPageView } from "@/lib/wiki/reader/related";
import { Button } from "@/components/ui/button";
import { RegenerateModal } from "./regenerate-modal";
import type { PageReview } from "@/lib/wiki/refresh/refresh-evidence";
import { OrganizeModal } from "./organize-modal";
import { AreaDetailPanel } from "./area-detail-panel";
import { CategoryIndex } from "./category-index";
import { SelectionToolbar } from "./selection-toolbar";
import { SCROLL_HEADING_EVENT } from "./command-palette";
import { STATE_BADGE, STATE_DOT } from "./vocab";
import { pageFileLabel } from "@/lib/wiki/store/page-location";
import { DriftBanner } from "./drift-banner";
import type { PageFreshnessReading } from "@/lib/wiki/freshness/page-freshness";
import { sameCommit } from "@/lib/wiki/freshness/freshness-summary";
import { freshnessAnchor } from "@/lib/wiki/placement/placement-summary";
import { FRESHNESS_OPEN, FRESHNESS_PARAM } from "@/lib/wiki/placement/reader-url";
import { InlineCode } from "./inline-code";
import { RelatedRail } from "./related-rail";
import { CitationModal } from "./citation-modal";
import { pageUrl, slugPageUrl } from "@/lib/wiki/page/page-url";
import { headingSlug } from "@/lib/wiki/page/heading-anchor";
import { useRouter } from "@/components/wiki/project-link";

type Props = {
  slug: string;
  review?: PageReview | null;
  frontmatter: Frontmatter;
  tocEntries: string[];
  pages: PageSummary[];
  /** HEAD as the request's Evidence placement read it, abbreviated as the
   *  basis label is, or null if the target isn't a git repo. Drives the
   *  Version rail and the Page freshness dialog. */
  currentHeadSha: string | null;
  /**
   * The Page's freshness as every per-Page surface reads it
   * (`readPageFreshness`): per-Reference Drift computed at view time
   * from per-symbol hashes, Lag, the one verdict, its Checkout remedy, the
   * Trunk basis and the clone's `code.root` error. Null when the
   * drift check itself failed, which renders as "unknown".
   */
  read: PageFreshnessReading | null;
  /** Top related pages by source overlap + cross-link (COD-18). */
  related: RelatedPageView[];
  wikiLocationBase: string;
  /**
   * The Features this Page explains, already rendered (`RelatedFeatures`).
   * A slot, so the reader shell learns nothing about the Feature map.
   */
  relatedFeatures?: React.ReactNode;
  children: React.ReactNode;
};

export function ReaderShell({
  slug,
  review,
  frontmatter,
  tocEntries,
  pages,
  currentHeadSha,
  read,
  related,
  wikiLocationBase,
  relatedFeatures,
  children,
}: Props) {
  const drift = read?.drift ?? null;
  const freshness = read?.verdict ?? null;
  const remedy = read?.remedy ?? null;
  const basis = read?.basis ?? null;
  // The trunk the verdict's placement judged against, which a
  // Missing-evidence confirmation names.
  const trunk = read?.drift.placement.trunk ?? null;
  const identityError = read?.identityError ?? null;
  const router = useRouter();
  const [openCitation, setOpenCitation] = useState<CitationRef | null>(null);
  // Keep the original evidence through a refresh of the underlying reader.
  const [dialog, setDialog] = useState<{ review?: PageReview | null } | null>(null);
  // A link may open the Page with its freshness dialog showing, as a State
  // chart's link to its owner Page does. Read once on arrival, and dropped
  // from the address so a reload or a shared link does not open it again.
  useEffect(() => {
    const url = new URL(window.location.href);
    if (url.searchParams.get(FRESHNESS_PARAM) !== FRESHNESS_OPEN) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- the address is the browser's: the server renders it closed
    setDialog({ review });
    url.searchParams.delete(FRESHNESS_PARAM);
    window.history.replaceState(window.history.state, "", url);
  }, [review]);
  const [organizeMode, setOrganizeMode] = useState<null | "move" | "merge">(null);
  const [activeHeading, setActiveHeading] = useState<string>(
    tocEntries[0] ?? "",
  );
  const contentRef = useRef<HTMLDivElement>(null);
  // The commit Lag counts from (2026-09-22): a Revalidation moves it
  // while `generated_at_sha` stands still, so "has the code moved since?" is
  // asked of the anchor, never of the generation stamp alone.
  const anchorSha = freshnessAnchor(frontmatter) ?? frontmatter.generated_at_sha;
  const revalidated = anchorSha === frontmatter.verified_at_sha;
  // One commit however each side abbreviates it: HEAD arrives at the basis
  // label's 12 characters, an anchor at whatever length it was stamped.
  const headMoved = currentHeadSha !== null && !sameCommit(currentHeadSha, anchorSha);
  const bannerShown = drift !== null && freshness !== null && freshness.tone !== "none";
  // A Category cites nothing by design, so no Lag is shown for it.
  const showsLag = freshness !== null && roleOf(frontmatter) !== "category";

  // Two lookups over every Page in the project, rebuilt on nothing but a new
  // `pages` array: they are read once per CrossLink in the rendered MDX, so a
  // per-render rebuild is a full scan of the wiki on every keystroke-scale
  // state change in the reader.
  const pageById = useMemo(
    () => new Map(pages.flatMap((p) => (p.id ? [[p.id, p] as const] : []))),
    [pages],
  );
  const titleToPage = useMemo(
    () => new Map(pages.map((p) => [p.title, p])),
    [pages],
  );

  // Id-first with a title fallback — same rule as resolveCrossLinkFromIndex,
  // so a bound link survives its target being retitled on regen. Null for an
  // unresolvable target, and for a link back to the page you are already on:
  // CrossLink renders those as text rather than as a link that does nothing.
  const crossLinkHref = ({ id, page }: { id?: string; page: string }) => {
    const target = (id ? pageById.get(id) : undefined) ?? titleToPage.get(page);
    if (!target || target.slug === slug) return null;
    return pageUrl(target);
  };

  // By id, not by comparing text: the id is derived the same way on both
  // sides (see heading-anchor.ts), so a heading carrying inline code or
  // emphasis — whose rendered text never equals the markdown the rail was
  // built from — still scrolls.
  const scrollToHeading = (text: string, pointer = false) => {
    const id = headingSlug(text);
    const heading = contentRef.current?.ownerDocument.getElementById(id);
    if (!heading || !contentRef.current?.contains(heading)) return;
    const container = heading.closest("[data-scroll-container]");
    // A short pointer jump can show direction. A search hit or keyboard
    // jump should be ready to read before the next keystroke.
    const glide = pointer && container &&
      !window.matchMedia?.("(prefers-reduced-motion: reduce)").matches &&
      Math.abs(heading.getBoundingClientRect().top - container.getBoundingClientRect().top) < container.clientHeight;
    heading.scrollIntoView({ behavior: glide ? "smooth" : "instant", block: "start" });
    setActiveHeading(text);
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

  useEffect(() => {
    if (!contentRef.current || tocEntries.length === 0) return;
    const container = contentRef.current.closest(
      "[data-scroll-container]",
    ) as HTMLElement | null;
    if (!container) return;
    const headingTextById = new Map<string, string>();
    for (const entry of tocEntries) {
      const id = headingSlug(entry);
      if (!headingTextById.has(id)) headingTextById.set(id, entry);
    }
    const headings = Array.from(contentRef.current.querySelectorAll("h2")).filter(
      (heading) => headingTextById.has(heading.id),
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
          const text = headingTextById.get(
            (visible[0].target as HTMLElement).id,
          );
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

  // Escape on the citation modal is `useDialogPanel`'s, inside CitationModal,
  // with the focus trap and restore. A second listener for the same key here
  // would make it ambiguous which one closed it.

  return (
    <CitationProvider value={{ onOpen: setOpenCitation }}>
      <CrossLinkProvider value={{ resolveHref: crossLinkHref }}>
        <div
          data-scroll-container
          className="flex min-h-0 min-w-0 flex-1 overflow-y-auto"
        >
          <div className="min-w-0 flex-1">
            <article
              ref={contentRef}
              className="mx-auto max-w-3xl px-4 pb-24 pt-8 sm:px-8 sm:pt-10"
            >
              {/* Rendered whenever the verdict has something to say — which
                  includes a Fresh Page with high Lag: still
                  accurate, possibly incomplete. `tone: "none"` is the silent
                  case. */}
              {bannerShown && (
                <DriftBanner
                  slug={slug}
                  drift={drift}
                  verdict={freshness}
                  basis={basis}
                  trunk={trunk}
                  identityError={identityError}
                  stamps={frontmatter}
                  onRegenerate={() => setDialog({ review })}
                  onOpenRef={setOpenCitation}
                />
              )}
              <div className="mb-2 flex items-center gap-2">
                {/* A Category is a grouping shelf, not an ordinary
                    overview — label and colour it so the two never read alike. */}
                {roleOf(frontmatter) === "category" ? (
                  <span className="inline-flex items-center gap-1 rounded bg-violet-500/15 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-violet-700 dark:text-violet-300">
                    <Boxes className="size-3" />
                    Category
                  </span>
                ) : (
                  <span className="rounded bg-indigo-100 px-2 py-0.5 text-[10px] font-medium uppercase tracking-wider text-indigo-900 dark:bg-indigo-950 dark:text-indigo-100">
                    {frontmatter.type}
                  </span>
                )}
                <span className="font-mono text-xs text-muted-foreground">
                  {pageFileLabel(slug, wikiLocationBase)}
                </span>
              </div>
              <h1 className="text-3xl font-semibold tracking-tight">
                {frontmatter.title}
              </h1>
              <div className="mt-3 flex flex-wrap items-center gap-x-2 gap-y-1.5 text-xs">
                {/* A Category is reference-less, so reference
                    freshness and the citation count don't apply — a Category
                    goes stale on membership change, not on code drift. */}
                {roleOf(frontmatter) !== "category" && (
                  <>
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
                  </>
                )}
                <span className="inline-flex items-center gap-1.5 rounded-full bg-muted px-2 py-0.5 font-mono text-muted-foreground">
                  {frontmatter.generated_at_sha}
                </span>
                {frontmatter.generated_by && (
                  <span className="text-muted-foreground">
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
              {relatedFeatures}
              {/* A Category lists every direct child Page (reference-less shelf);
                  an Area keeps its coverage/deepen affordance. */}
              {roleOf(frontmatter) === "category" ? (
                <CategoryIndex currentId={frontmatter.id ?? null} pages={pages} />
              ) : roleOf(frontmatter) === "area" ? (
                <AreaDetailPanel slug={slug} />
              ) : null}
              {/* The reader's line length is governed by the prose type scale
                  in `globals.css`, not by a width cap here — capping the
                  paragraphs would leave them narrower than the banner, CTA and
                  diagrams they sit between. */}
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
                        {/* A real fragment link, so the entry can be opened in a
                            new tab, copied, and read as a link — and so it still
                            works before hydration. The handler only adds what the
                            anchor can't do on its own: smooth scrolling and the
                            active-entry highlight. */}
                        <a
                          href={`#${headingSlug(e)}`}
                          onClick={(event) => {
                            if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
                            event.preventDefault();
                            scrollToHeading(e, event.detail > 0);
                          }}
                          aria-current={isActive ? "location" : undefined}
                          className={`block w-full border-l-2 px-3 py-1 text-left text-xs transition-colors ${
                            isActive
                              ? "-ml-px border-primary font-medium text-foreground"
                              : "-ml-px border-transparent text-muted-foreground hover:text-foreground"
                          }`}
                        >
                          <InlineCode text={e} />
                        </a>
                      </li>
                    );
                  })}
                </ul>
              ) : (
                <p className="text-[11px] text-muted-foreground">
                  No headings on this page.
                </p>
              )}
              {related.length > 0 && (
                <RelatedRail
                  related={related}
                  hrefFor={(page) =>
                    pageUrl({
                      id: page.pageId,
                      title: page.title,
                      slug: page.slug,
                    })
                  }
                />
              )}
              <div className="mt-6 border-t border-border pt-4">
                {/* Type and freshness live in the masthead; the rail keeps
                    the git delta (Freshness anchor → HEAD) that only it shows. */}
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
                  {frontmatter.verified_at_sha && (
                    <div className="flex justify-between">
                      <dt className="text-muted-foreground">Verified</dt>
                      <dd className="font-mono">{frontmatter.verified_at_sha}</dd>
                    </div>
                  )}
                  {currentHeadSha && (
                    <div className="flex justify-between">
                      <dt className="text-muted-foreground">HEAD</dt>
                      <dd
                        className={`font-mono ${
                          headMoved ? "text-amber-700 dark:text-amber-400" : ""
                        }`}
                        title={
                          remedy?.kind === "pull"
                            ? "HEAD is older than this Page's evidence"
                            : undefined
                        }
                      >
                        {currentHeadSha}
                      </dd>
                    </div>
                  )}
                </dl>
                {/* Why Lag is unknown, where nothing else says it. A Lag no
                    Revalidation can restore (no trunk, git too old, unreadable
                    history) does not take the verdict's recovery branch
                    (amended 2026-09-24), so a Fresh Page reads tone
                    "none" and no banner carries the reason. The rail shows
                    no Lag figure otherwise: the banner's Lag row, which names
                    the Trunk basis, is where Lag is read. */}
                {showsLag && !bannerShown && freshness.lag.kind === "unknown" && (
                  <p className="mt-2 text-[11px] text-muted-foreground">
                    {freshness.lag.reason}
                  </p>
                )}
                {/* Under a Checkout remedy the dialog this opens is the remedy
                    view: it names the remedy and offers no write, except a
                    human's under fetch-then-confirm. */}
                <Button
                  variant="outline"
                  size="sm"
                  aria-haspopup="dialog"
                  onClick={() => setDialog({ review })}
                  className="mt-3 w-full"
                >
                  <RefreshCw className="size-3" />
                  Refresh
                </Button>

                {/* Manual consolidation: re-file or merge this page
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
          open={dialog !== null}
          review={dialog?.review}
          onClose={() => setDialog(null)}
          slug={slug}
          title={frontmatter.title}
          anchorSha={anchorSha}
          revalidated={revalidated}
          headSha={currentHeadSha}
          wikiLocationBase={wikiLocationBase}
          verdict={freshness}
          trunk={trunk}
          identityError={identityError}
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
              const keep = pages.find((page) => page.slug === keepSlug);
              router.push(keep ? pageUrl(keep) : slugPageUrl(keepSlug));
            }}
          />
        )}
      </CrossLinkProvider>
    </CitationProvider>
  );
}
