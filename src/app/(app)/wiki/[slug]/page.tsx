import { cache } from "react";
import { notFound, redirect } from "next/navigation";
import { systemGit } from "@/lib/git";
import {
  extractH2Headings,
  parseFrontmatterScalars,
} from "@/lib/wiki/read";
import { listPagesWithFrontmatter } from "@/lib/wiki/wiki-pages";
import { loadWikiPagesCached } from "@/lib/wiki/wiki-index";
import { type CompiledPage } from "@/lib/wiki/render";
import { compilePageCached } from "@/lib/wiki/compile-cache";
import { checkPageFormat } from "@/lib/wiki/format-health";
import { resolveAppWikiTarget } from "@/lib/wiki/target";
import { checkPageDrift } from "@/lib/drift";
import { openEvidencePlacement } from "@/lib/wiki/evidence-placement";
import { pageLag } from "@/lib/wiki/page-freshness";
import { resolveFreshnessThresholds } from "@/lib/wiki/policy";
import { freshnessVerdict } from "@/lib/wiki/freshness-verdict";
import { relatedPagesForReader } from "@/lib/wiki/related";
import { ReaderShell } from "@/components/wiki/reader-shell";
import { MalformedPageView } from "@/components/wiki/malformed-page";
import { withSearchParams, type PageSearchParams } from "@/lib/wiki/page-url";
import { resolvePageRequest } from "@/lib/wiki/page-route";
import { effectiveWikiLabelBase } from "@/lib/wiki/page-location-server";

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
  const currentHeadShaPromise = systemGit.headSha(cwd);
  // One Evidence placement for this request (ADR-0059), opened alongside the
  // compile like the rest of the git work.
  const placementPromise = openEvidencePlacement({ cwd, wikiDir });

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
  const [loaded, currentHeadSha, drift] = await Promise.all([
    loadedPromise,
    currentHeadShaPromise,
    // Drift never blocks the read experience — a failed check renders as
    // "unknown", not an error page.
    placementPromise
      .then((placement) => checkPageDrift(frontmatter, { cwd, placement }))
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

  // Drift and Lag are two questions from two sources — current file content
  // and committed trunk history (ADR-0041) — joined into the one verdict every
  // surface reads. Both read the request's one placement, which a Drift result
  // proves was opened. A failed Lag computation degrades to Unknown, which the
  // verdict handles explicitly rather than reading as zero.
  const freshness = drift
    ? freshnessVerdict(
        {
          drift: drift.state,
          lag: await pageLag(await placementPromise, raw.slug, frontmatter),
          refs: drift.refs,
        },
        await resolveFreshnessThresholds(wikiDir),
      )
    : null;

  return (
    <ReaderShell
      slug={raw.slug}
      frontmatter={frontmatter}
      tocEntries={tocEntries}
      pages={pages}
      currentHeadSha={currentHeadSha}
      drift={drift}
      freshness={freshness}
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
