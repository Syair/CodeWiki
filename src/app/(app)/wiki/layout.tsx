import { listPagesWithFrontmatter } from "@/lib/wiki/wiki-pages";
import { loadWikiPagesCached } from "@/lib/wiki/wiki-index";
import { resolveAppWikiTarget } from "@/lib/wiki/target";
import { loadReviewQueue } from "@/lib/catchup/load";
import { WikiSidebar } from "@/components/wiki/sidebar";
import { CommandPalette } from "@/components/wiki/command-palette";

export default async function WikiLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const { wikiDir } = await resolveAppWikiTarget();
  // Both chains need only the resolved target, so they start together. The
  // review queue used to wait behind the whole page corpus for no reason: this
  // layout wraps every wiki route, so that wait was on the critical path of
  // every navigation.
  //
  // `loadWikiPagesCached` is the one page read shared across this render
  // (COD-47) — the sidebar here, the page's own sidebar, and the related-pages
  // rail all draw on it through cache(), which also means these two branches
  // racing for it still perform a single read.
  const [pages, reviewQueue] = await Promise.all([
    loadWikiPagesCached(wikiDir).then((loaded) =>
      listPagesWithFrontmatter(wikiDir, loaded),
    ),
    // Proactive review-queue count (ADR-0021): server-rendered so it refreshes
    // with the rest of the sidebar on router.refresh() after a queue action.
    loadReviewQueue(wikiDir),
  ]);
  const reviewQueueCount = reviewQueue.length;
  return (
    <div className="relative flex min-h-0 min-w-0 max-w-full flex-1 overflow-hidden">
      <WikiSidebar pages={pages} reviewQueueCount={reviewQueueCount} />
      <div className="flex min-w-0 flex-1 flex-col pt-11 md:pt-0">{children}</div>
      <CommandPalette />
    </div>
  );
}
