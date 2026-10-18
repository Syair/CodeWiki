import { cache } from "react";
import { notFound, redirect } from "next/navigation";
import {
  extractH2Headings,
  parseFrontmatterScalars,
} from "@/lib/wiki/page/read";
import { listPagesWithFrontmatter } from "@/lib/wiki/page/wiki-pages";
import { loadWikiPagesCached } from "@/lib/wiki/page/wiki-index";
import { type CompiledPage } from "@/lib/wiki/render/render";
import { compilePageCached } from "@/lib/wiki/render/compile-cache";
import { checkPageFormat } from "@/lib/wiki/render/format-health";
import { resolveAppWikiTarget } from "@/lib/wiki/runtime/target";
import { LABEL_SHA_LENGTH, openEvidencePlacement } from "@/lib/wiki/citations/evidence-placement";
import { readPageFreshness } from "@/lib/wiki/freshness/page-freshness";
import { relatedPagesForReader } from "@/lib/wiki/links/related";
import { ReaderShell } from "@/components/wiki/reader-shell";
import { MalformedPageView } from "@/components/wiki/malformed-page";
import { withSearchParams, type PageSearchParams } from "@/lib/wiki/page/page-url";
import { resolvePageRequest } from "@/lib/wiki/page/page-route";
import { effectiveWikiLabelBase } from "@/lib/wiki/page/page-location-server";

type Params = Promise<{ slug: string }>;
type SearchParams = Promise<PageSearchParams>;

const resolveRequestedPage = cache(resolvePageRequest);

export default async function WikiPage({
  params,
  searchParams,
}: {
  params: Params;
  searchParams: SearchParams;
}) {
  const { slug } = await params;
  const { cwd, wikiDir } = await resolveAppWikiTarget();
  const resolved = await resolveRequestedPage(slug, wikiDir);
  if (!resolved) notFound();
  const { page: raw, id, canonicalUrl, isCanonical } = resolved;

  if (id && !isCanonical) {
    redirect(withSearchParams(canonicalUrl, await searchParams));
  }

  // An externally-edited page can stop being valid wiki MDX; that must never
  // crash the reader. Run the same renderability gate as `checkPageFormat`
  // (ADR-0007), including Mermaid grammar validation,
  // — the component allowlist scan catches rogue components, which compile
  // fine but throw mid-React-render, and the compile catches broken
  // frontmatter/MDX. On failure, fall back to the malformed view, which names
  // what's wrong and offers the one-click reformat repair.
  let format: Awaited<ReturnType<typeof checkPageFormat>>;
  try {
    format = await checkPageFormat(raw.source);
  } catch (err) {
    format = {
      ok: false,
      errors: [err instanceof Error ? err.message : String(err)],
    };
  }
  if (!format.ok) {
    return <MalformedPageView slug={raw.slug} errors={format.errors} source={raw.source} />;
  }

  // The full corpus is still needed by the sidebar and related rail. Start it
  // alongside independent git work so it overlaps the selected page's compile
  // instead of blocking identity resolution.
  const loadedPromise = loadWikiPagesCached(wikiDir);
  // One Evidence placement for this request (ADR-0059), opened alongside the
  // compile like the rest of the git work. HEAD is the one it read, never a
  // second `rev-parse`: Drift, Lag, the verdict and the HEAD the Version rail
  // prints then describe one checkout even when a commit lands mid-request.
  // Printed at the basis label's length, as the drift dashboard prints it.
  const placementPromise = openEvidencePlacement({ cwd, wikiDir });
  const currentHeadShaPromise = placementPromise
    .then((placement) => placement.facts.head?.slice(0, LABEL_SHA_LENGTH) ?? null)
    .catch(() => null);

  let compiled: CompiledPage | null = null;
  let compileError: string | null = null;
  try {
    compiled = await compilePageCached(raw.source);
  } catch (err) {
    compileError = err instanceof Error ? err.message : String(err);
  }
  if (compiled === null) {
    const errors = [
      ...(compileError ? [compileError] : []),
    ];
    return <MalformedPageView slug={raw.slug} errors={errors} source={raw.source} />;
  }
  const { content, frontmatter } = compiled;
  const [loaded, currentHeadSha, read] = await Promise.all([
    loadedPromise,
    currentHeadShaPromise,
    // Drift and Lag are two questions from two sources — current file content
    // and committed trunk history (ADR-0041) — joined into the one verdict
    // every surface reads, by the one composition get_page reads through too,
    // on the request's one placement. Freshness never blocks the read
    // experience: a failed check renders as "unknown", not an error page.
    placementPromise
      .then((placement) =>
        readPageFreshness({ cwd, wikiDir }, { key: raw.slug, frontmatter }, { placement }),
      )
      .catch(() => null),
  ]);
  // One corpus read shared with the page sidebar and related rail (COD-47).
  const [pages, related] = await Promise.all([
    listPagesWithFrontmatter(wikiDir, loaded),
    // Related-pages rail (COD-18). A page with no stamped id can't be scored;
    // relevance failures never block the read, so they degrade to an empty rail.
    frontmatter.id
      ? relatedPagesForReader(wikiDir, frontmatter.id, {}, loaded).catch(() => [])
      : Promise.resolve([]),
  ]);
  const tocEntries = extractH2Headings(raw.source);

  return (
    <ReaderShell
      slug={raw.slug}
      frontmatter={frontmatter}
      tocEntries={tocEntries}
      pages={pages}
      currentHeadSha={currentHeadSha}
      drift={read?.drift ?? null}
      freshness={read?.verdict ?? null}
      remedy={read?.remedy ?? null}
      basis={read?.basis ?? null}
      // The trunk the verdict's placement judged against, for the name a
      // Missing-evidence confirmation gives it, and the clone's code.root
      // error, for the reader's configuration notice (ADR-0059).
      trunk={read?.drift.placement.trunk ?? null}
      identityError={read?.identityError ?? null}
      related={related}
      wikiLocationBase={effectiveWikiLabelBase(cwd, wikiDir)}
    >
      {content}
    </ReaderShell>
  );
}

export async function generateMetadata({ params }: { params: Params }) {
  const { slug } = await params;
  const { wikiDir } = await resolveAppWikiTarget();
  const resolved = await resolveRequestedPage(slug, wikiDir);
  if (!resolved) return { title: "Not found" };
  const raw = resolved.page;
  try {
    const { frontmatter } = await compilePageCached(raw.source);
    return { title: frontmatter.title };
  } catch {
    // Malformed page — the body renders the reformat view; salvage a title.
    return { title: parseFrontmatterScalars(raw.source).title ?? slug };
  }
}
