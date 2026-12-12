import { cache } from "react";
import { notFound, redirect } from "next/navigation";
import { extractH2Headings, isValidSlug, type RawPage } from "@/lib/wiki/store/read";
import { parseFrontmatterScalars } from "@/lib/wiki/page/frontmatter";
import { listPagesWithFrontmatter, loadWikiPages } from "@/lib/wiki/store/wiki-pages";
import { loadWikiPagesCached } from "@/lib/wiki/store/wiki-index";
import { pageFileName, pagePath } from "@/lib/wiki/store/layout";
import { loadOrBuildRoutingMapReadOnly } from "@/lib/wiki/store/routing-map";
import type { CompiledPage } from "@/lib/wiki/page/compile-core";
import { compilePageCached } from "./compile-cache";
import { checkPageFormat } from "@/lib/wiki/store/format-health";
import { openEvidencePlacement } from "@/lib/wiki/placement/evidence-placement";
import { LABEL_SHA_LENGTH } from "@/lib/wiki/placement/placement-summary";
import { readPageFreshness } from "@/lib/wiki/freshness/page-freshness";
import { reviewOf } from "@/lib/wiki/refresh/refresh-evidence";
import { relatedPagesForReader } from "@/lib/wiki/reader/related";
import { ReaderShell } from "@/components/wiki/reader-shell";
import { RelatedFeatures } from "@/components/wiki/feature-map/related-features";
import { loadFeatureMap } from "@/lib/wiki/feature-map/load";
import { featuresLinkingPage, findFeature } from "@/lib/wiki/feature-map/outline";
import type { PageId } from "@/lib/wiki/page/id-format";
import { MalformedPageView } from "@/components/wiki/malformed-page";
import { slugPageUrl, withSearchParams, type PageSearchParams } from "@/lib/wiki/page/page-url";
import { readReturnContext, scopedWikiUrl } from "@/lib/wiki/placement/reader-url";
import { resolvePageRequest } from "@/lib/wiki/reader/page-route";
import { effectiveWikiLabelBase } from "@/lib/wiki/store/page-location-server";
import { ASK_CHECKOUT_PARAM, checkoutToken } from "@/lib/wiki/workspace/checkout-token";
import { assertImpactDirectory, readExact, readImpactDirectory } from "@/lib/wiki/workspace-impact/snapshot";
import { OperationError } from "@/lib/outcome";
import { AskCitationRefused, CHECKOUT_MOVED_REASON } from "@/components/wiki/ask-citation-refused";
import { readerScope, pinnedReaderPage, servedScope, type ReaderParams } from "../scope";
import { checkedSearchResult } from "../search-result";

type Params = ReaderParams<{ slug: string }>;
type SearchParams = Promise<PageSearchParams>;

type RequestedPage = Awaited<ReturnType<typeof resolvePageRequest>> | "checkout-changed";

const loadCitationMap = cache(loadOrBuildRoutingMapReadOnly);

// Share the same checked Page read between the body and its title.
const resolveRequestedPage = cache(async (
  slug: string, wikiDir: string, cwd: string, projectId: string | null, checkout: PageSearchParams[string],
): Promise<RequestedPage> => {
  if (checkout === undefined) return resolvePageRequest(slug, wikiDir);
  if (typeof checkout !== "string" || !projectId) return "checkout-changed";

  const signal = new AbortController().signal;
  const [source, wiki] = await Promise.all([readImpactDirectory(cwd, signal), readImpactDirectory(wikiDir, signal)]);
  if (!source || !wiki || checkoutToken(projectId, source, wiki) !== checkout) return "checkout-changed";

  const wikiPin = { ...wiki, registeredPath: wikiDir };
  const readOne = async (storageSlug: string): Promise<RawPage | null> => {
    if (!isValidSlug(storageSlug)) return null;
    const file = await readExact(wiki.path, pageFileName(storageSlug), Infinity, signal, wikiPin);
    if (file.kind === "missing") return null;
    if (file.kind !== "ok") throw new OperationError("conflict", CHECKOUT_MOVED_REASON);
    return { slug: storageSlug, source: file.text, path: pagePath(wiki.path, storageSlug) };
  };

  // Recheck the registered paths before using the result, even if the read failed.
  const [read] = await Promise.allSettled([resolvePageRequest(slug, wikiDir, {
    loadMap: loadCitationMap,
    readOne,
    loadCorpus: async (dir) => {
      await assertImpactDirectory(wikiPin, signal);
      return loadWikiPages(dir, readOne);
    },
  })]);
  try {
    await Promise.all([
      assertImpactDirectory({ ...source, registeredPath: cwd }, signal),
      assertImpactDirectory(wikiPin, signal),
    ]);
  } catch {
    return "checkout-changed";
  }
  if (read.status === "rejected") {
    if (read.reason instanceof OperationError && read.reason.outcome === "conflict") return "checkout-changed";
    throw read.reason;
  }
  return read.value;
});

async function WikiPage({
  params,
  searchParams,
}: {
  params: Params;
  searchParams: SearchParams;
}) {
  const { slug } = await params;
  const query = await searchParams;
  const scope = await servedScope(params, { wikiUrl: slugPageUrl(slug), searchParams: query });
  if (!scope) return null;
  const { cwd, wikiDir } = scope.target;
  const resolved = await resolveRequestedPage(slug, wikiDir, cwd, scope.projectId, query[ASK_CHECKOUT_PARAM]);
  if (resolved === "checkout-changed") return <AskCitationRefused reason={CHECKOUT_MOVED_REASON} />;
  if (!resolved) notFound();
  const { page: raw, id, canonicalUrl, isCanonical } = resolved;

  if (id && !isCanonical) {
    redirect(scopedWikiUrl(scope.projectId, withSearchParams(canonicalUrl, query)));
  }

  // An externally-edited page can stop being valid wiki MDX; that must never
  // crash the reader. The renderability gate includes Mermaid
  // grammar validation; its component allowlist scan catches rogue components,
  // which compile fine but throw mid-React-render, and the compile catches
  // broken frontmatter/MDX. On failure, fall back to the malformed view, which names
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
  // One Evidence placement for this request, opened alongside the
  // compile like the rest of the git work. HEAD is the one it read, never a
  // second `rev-parse`: Drift, Lag, the verdict and the HEAD the Version rail
  // prints then describe one checkout even when a commit lands mid-request.
  // Printed at the basis label's length, as the drift dashboard prints it.
  //
  // Each read below degrades rather than failing the Page, and says so in the
  // terminal: the degradation is deliberate, a bug behind it must not be
  // invisible (as /wiki/plan logs its own).
  const degrade = <T,>(what: string, fallback: T) => (error: unknown): T => {
    console.error(`[wiki/${raw.slug}] ${what}; rendering without it:`, error);
    return fallback;
  };
  const placementPromise = openEvidencePlacement({ cwd, wikiDir })
    .catch(degrade("could not open Evidence placement", null));
  const currentHeadShaPromise = placementPromise.then(
    (placement) => placement?.facts.head?.slice(0, LABEL_SHA_LENGTH) ?? null,
  );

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
  // The Page's Features are the Feature map's to say, read on the request
  // and stored nowhere. A map that is absent, damaged or unreadable leaves
  // the Page as it is without the block.
  const featureMapPromise = loadFeatureMap(wikiDir).catch(
    degrade("could not read the Feature map", null),
  );
  const [loaded, currentHeadSha, review, read] = await Promise.all([
    loadedPromise,
    currentHeadShaPromise,
    reviewOf(raw.source, frontmatter, cwd).catch(degrade("could not capture cited evidence", null)),
    // Drift and Lag are two questions from two sources — current file content
    // and committed trunk history — joined into the one verdict
    // every surface reads, by the one composition get_page reads through too,
    // on the request's one placement. Freshness never blocks the read
    // experience: a failed check renders as "unknown", not an error page.
    placementPromise.then((placement) =>
      placement
        ? readPageFreshness({ cwd, wikiDir }, { key: raw.slug, frontmatter }, { placement })
          .catch(degrade("could not read freshness", null))
        : null,
    ),
  ]);
  // One corpus read shared with the page sidebar and related rail (COD-47).
  const [pages, related] = await Promise.all([
    listPagesWithFrontmatter(wikiDir, loaded),
    // Related-pages rail (COD-18). A page with no stamped id can't be scored;
    // relevance failures never block the read, so they degrade to an empty rail.
    frontmatter.id
      ? relatedPagesForReader(
        wikiDir, frontmatter.id, {}, loaded,
        query[ASK_CHECKOUT_PARAM] === undefined ? undefined : loadCitationMap,
      ).catch(degrade("could not score related Pages", []))
      : Promise.resolve([]),
  ]);
  const tocEntries = extractH2Headings(raw.source);
  const featureMap = await featureMapPromise;
  const pageId = (frontmatter.id ?? null) as PageId | null;
  const returnId = readReturnContext(query);
  const relatedFeatures =
    featureMap?.status === "ok" && pageId ? (
      <RelatedFeatures
        page={{ id: pageId, title: frontmatter.title }}
        links={featuresLinkingPage(featureMap.map, pageId)}
        returnTo={returnId ? findFeature(featureMap.map, returnId) : null}
        returnGone={returnId && !findFeature(featureMap.map, returnId) ? returnId : null}
      />
    ) : null;

  return (
    <ReaderShell
      slug={raw.slug}
      review={review}
      frontmatter={frontmatter}
      tocEntries={tocEntries}
      pages={pages}
      currentHeadSha={currentHeadSha}
      read={read}
      related={related}
      wikiLocationBase={effectiveWikiLabelBase(cwd, wikiDir)}
      relatedFeatures={relatedFeatures}
    >
      {content}
    </ReaderShell>
  );
}

export async function generateMetadata({ params, searchParams }: { params: Params; searchParams: SearchParams }) {
  if ((await searchParams)?.searchWorkspace !== undefined) return { title: "Workspace search result" };
  const { slug, projectId } = await params;
  const scope = await readerScope(projectId);
  if (scope.kind !== "served") return {};
  const { cwd, wikiDir } = scope.target;
  const resolved = await resolveRequestedPage(slug, wikiDir, cwd, scope.projectId, (await searchParams)[ASK_CHECKOUT_PARAM]);
  if (resolved === "checkout-changed") return { title: "Not opened" };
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

export default pinnedReaderPage(checkedSearchResult(WikiPage));
