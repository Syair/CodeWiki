import { createHash } from "node:crypto";
import { CorpusRevision } from "@/components/wiki/corpus-revision";
import { listPagesWithFrontmatterCached, loadWikiPagesCached } from "@/lib/wiki/store/wiki-index";
import { ProjectBoundary } from "@/components/wiki/project-boundary";
import { ProjectUnavailable } from "@/components/wiki/project-unavailable";
import { readerCheckout, readerScope, type ReaderParams } from "./scope";
import { WikiSidebar } from "@/components/wiki/sidebar";
import { CommandPalette } from "@/components/wiki/command-palette";
import { AskOverlay } from "@/components/wiki/ask-overlay";

export default async function WikiLayout({
  children,
  params,
}: {
  children: React.ReactNode;
  params: ReaderParams;
}) {
  const scope = await readerScope((await params).projectId);
  // A Project id that leads to no one checkout is explained here, in place of
  // the reader: the sidebar and the page would otherwise have to be some
  // project's, and the URL names none this machine can open.
  if (scope.kind === "unknown") {
    return <ProjectUnavailable kind="unknown" projectId={scope.projectId} />;
  }
  if (scope.kind === "ambiguous") {
    return (
      <ProjectUnavailable
        kind="ambiguous"
        projectId={scope.projectId}
        checkouts={scope.checkouts.map(({ project, wikiDir }) => ({
          name: project.name,
          path: project.path,
          wikiDir,
        }))}
      />
    );
  }
  // The page is about to redirect or to answer not-found (`servedScope`);
  // nothing of any project is drawn around that.
  if (scope.kind !== "served") return children;
  const { wikiDir } = scope.target;
  const checkout = await readerCheckout(scope);
  // `loadWikiPagesCached` is the one page read shared across this render
  // (COD-47) — the sidebar here, the page's own sidebar, and the related-pages
  // rail all draw on it through cache(). The nav listing derives from that
  // single corpus rather than walking the directory again: this layout wraps
  // every wiki route, so a second read would sit on the critical path of every
  // navigation.
  const loaded = await loadWikiPagesCached(wikiDir);
  const pages = await listPagesWithFrontmatterCached(wikiDir, loaded);
  // Revalidation changes neither the slug nor the generation time. Hash
  // the strings already loaded for this render. Length in UTF-16 code
  // units delimits each source without JSON-escaping whole MDX bodies.
  const corpus = createHash("sha256").update(checkout);
  for (const { slug, source } of loaded) {
    corpus.update(JSON.stringify([slug, source.length])).update(source, "utf16le");
  }
  return (
    <ProjectBoundary checkout={checkout}>
      <CorpusRevision value={corpus.digest("hex")}>
        <div data-codewiki-checkout={checkout} className="relative flex min-h-0 min-w-0 max-w-full flex-1 overflow-hidden">
          <WikiSidebar pages={pages} />
          <div className="flex min-w-0 flex-1 flex-col pt-11 md:pt-0">{children}</div>
          <CommandPalette />
          {/* Mounted with the palette so Ask spans every reader route from one
              instance — its transcript is client state that must outlive a
              navigation. */}
          <AskOverlay />
        </div>
      </CorpusRevision>
    </ProjectBoundary>
  );
}
