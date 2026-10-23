"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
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
import type { PageSummary } from "@/lib/wiki/page/read";
import type { Frontmatter } from "@/lib/wiki/page/schema";
import { roleOf } from "@/lib/wiki/page/schema";
import type { DriftReport } from "@/lib/drift/check";
import type { RelatedPageView } from "@/lib/wiki/links/related";
import { Button } from "@/components/ui/button";
import { RegenerateModal } from "./regenerate-modal";
import { OrganizeModal } from "./organize-modal";
import { AreaDetailPanel } from "./area-detail-panel";
import { CategoryIndex } from "./category-index";
import { SelectionToolbar } from "./selection-toolbar";
import { SCROLL_HEADING_EVENT } from "./command-palette";
import { STATE_BADGE, STATE_DOT } from "./vocab";
import { pageFileLabel } from "@/lib/wiki/page/page-location";
import { DriftBanner } from "./drift-banner";
import type { FreshnessVerdict } from "@/lib/wiki/freshness/freshness-verdict";
import { REPAIR_ACTIONS, sameCommit } from "@/lib/wiki/freshness/freshness-summary";
import { freshnessAnchor } from "@/lib/wiki/freshness/lag";
import type { CheckoutRemedyNotice } from "@/lib/wiki/citations/placement-summary";
import { RelatedRail } from "./related-rail";
import { CitationModal } from "./citation-modal";
import { pageUrl } from "@/lib/wiki/page/page-url";
import { headingSlug } from "@/lib/wiki/render/heading-anchor";

type Props = {
  slug: string;
  frontmatter: Frontmatter;
  tocEntries: string[];
  pages: PageSummary[];
  /** HEAD as the request's Evidence placement read it, abbreviated as the
   *  basis label is, or null if the target isn't a git repo. Drives the
   *  Version rail and the Page freshness dialog. */
  currentHeadSha: string | null;
  /** Per-reference drift computed server-side at view time (ADR-0002).
   *  Null when the check itself failed — rendered as "unknown". */
  drift: DriftReport | null;
  /** Drift + Lag + the repair recommendation, one shared verdict (ADR-0041).
   *  Null only when drift itself could not be computed. */
  freshness: FreshnessVerdict | null;
  /** The verdict's Checkout remedy with its one wording (ADR-0059); null
   *  when it names none, or when there is no verdict. */
  remedy: CheckoutRemedyNotice | null;
  /** The Trunk basis Lag was counted on, `<ref>@<sha>`; null without one. */
  basis: string | null;
  /**
   * The trunk the Page's evidence was judged against, which a
   * Missing-evidence confirmation names (ADR-0059); null without a basis.
   */
  trunk: string | null;
  /**
   * The clone's one `code.root` configuration error (ADR-0059:27); null in
   * the code repository this wiki documents.
   */
  identityError: string | null;
  /** Top related pages by source overlap + cross-link (ADR-0018, COD-18). */
  related: RelatedPageView[];
  wikiLocationBase: string;
  children: React.ReactNode;
};

export function ReaderShell({
  slug,
  frontmatter,
  tocEntries,
  pages,
  currentHeadSha,
  drift,
  freshness,
  remedy,
  basis,
  trunk,
  identityError,
  related,
  wikiLocationBase,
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
  // The commit Lag counts from (ADR-0041, 2026-09-22): a Revalidation moves it
  // while `generated_at_sha` stands still, so "has the code moved since?" is
  // asked of the anchor, never of the generation stamp alone.
  const anchorSha = freshnessAnchor(frontmatter) ?? frontmatter.generated_at_sha;
  const revalidated = anchorSha === frontmatter.verified_at_sha;
  // One commit however each side abbreviates it: HEAD arrives at the basis
  // label's 12 characters, an anchor at whatever length it was stamped.
  const headMoved = currentHeadSha !== null && !sameCommit(currentHeadSha, anchorSha);
  const bannerShown = drift !== null && freshness !== null && freshness.tone !== "none";
  // A Category cites nothing by design (ADR-0032), so no Lag is shown for it.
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

  // Id-first with a title fallback (ADR-0013) — same rule as resolveCrossLink,
  // so a bound link survives its target being retitled on regen. Null for an
  // unresolvable target, and for a link back to the page you are already on:
  // CrossLink renders those as text rather than as a link that does nothing.
  const crossLinkHref = ({ id, page }: { id?: string; page: string }) => {
    const target = (id ? pageById.get(id) : undefined) ?? titleToPage.get(page);
    if (!target || target.slug === slug) return null;
    return pageUrl(target);
  };

  // By id now, not by comparing text: the id is derived the same way on both
  // sides (see heading-anchor.ts), which also fixes headings carrying inline
  // code or emphasis — their rendered text never equalled the markdown the rail
  // was built from, so those entries scrolled nowhere.
  const scrollToHeading = (text: string) => {
    const id = headingSlug(text);
    const heading = contentRef.current?.ownerDocument.getElementById(id);
    if (!heading || !contentRef.current?.contains(heading)) return;
    heading.scrollIntoView({ behavior: "smooth", block: "start" });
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

  // Track active heading on scroll.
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

  // Escape on the citation modal is `useDialogPanel`'s, inside CitationModal —
  // along with the focus trap and the focus restore that a bare keydown
  // listener out here never had. A second listener for the same key only made
  // it ambiguous which one closed it.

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
              className="mx-auto max-w-3xl px-8 pb-24 pt-10"
            >
              {/* Rendered whenever the verdict has something to say — which
                  now includes a Fresh Page with high Lag (ADR-0041): still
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
                  onRegenerate={() => setRegenOpen(true)}
                  onOpenRef={setOpenCitation}
                />
              )}
              <div className="mb-2 flex items-center gap-2">
                {/* ADR-0032: a Category is a grouping shelf, not an ordinary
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
                {/* A Category is reference-less (ADR-0032), so reference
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
              {/* A Category lists every direct child Page (reference-less shelf);
                  an Area keeps its coverage/deepen affordance. */}
              {roleOf(frontmatter) === "category" ? (
                <CategoryIndex currentId={frontmatter.id ?? null} pages={pages} />
              ) : roleOf(frontmatter) === "area" ? (
                <AreaDetailPanel slug={slug} />
              ) : null}
              {/* The reader's line length is governed by the prose type scale
                  in `globals.css`, not by a width cap here — capping the
                  paragraphs left them narrower than the banner, CTA and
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
                            event.preventDefault();
                            scrollToHeading(e);
                          }}
                          aria-current={isActive ? "location" : undefined}
                          className={`block w-full border-l-2 px-3 py-1 text-left text-xs transition-colors ${
                            isActive
                              ? "-ml-px border-primary font-medium text-foreground"
                              : "-ml-px border-transparent text-muted-foreground hover:text-foreground"
                          }`}
                        >
                          {e}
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
                {/* Type and freshness now live in the masthead; the rail keeps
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
                    history) no longer takes the verdict's recovery branch
                    (ADR-0041, amended 2026-09-24), so a Fresh Page reads tone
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
                  onClick={() => setRegenOpen(true)}
                  className="mt-3 w-full"
                >
                  <RefreshCw className="size-3" />
                  Refresh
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
          anchorSha={anchorSha}
          revalidated={revalidated}
          headSha={currentHeadSha}
          wikiLocationBase={wikiLocationBase}
          recommended={freshness?.recommended ?? null}
          // With no verdict nothing was judged, so nothing is withheld.
          alternates={freshness?.alternates ?? REPAIR_ACTIONS}
          remedy={remedy}
          // A human's alone under fetch-then-confirm (ADR-0059); this dialog
          // is the person's, so it offers them and takes the confirmation.
          humanOnly={freshness?.humanOnly ?? []}
          trunk={trunk}
          // A clone that failed the code.root check: the one configuration
          // error when the placement named it, else the verdict's reason.
          configurationError={
            freshness?.wrongRepository ? (identityError ?? freshness.reason) : null
          }
          // Drift that could not be computed keeps Refresh on offer, as before.
          hasStaleRefs={drift ? drift.refs.some((ref) => ref.status === "stale") : true}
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
              router.push(keep ? pageUrl(keep) : `/wiki/${keepSlug}`);
            }}
          />
        )}
      </CrossLinkProvider>
    </CitationProvider>
  );
}
