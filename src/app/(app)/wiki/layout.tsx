import { listPagesWithFrontmatter } from "@/lib/wiki/store/wiki-pages";
import { loadWikiPagesCached } from "@/lib/wiki/store/wiki-index";
import { resolveAppWikiTarget } from "@/lib/wiki/store/target";
import { WikiSidebar } from "@/components/wiki/sidebar";
import { CommandPalette } from "@/components/wiki/command-palette";
import { AskOverlay } from "@/components/wiki/ask-overlay";

export default async function WikiLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const target = await resolveAppWikiTarget();
  const { wikiDir } = target;
  // `loadWikiPagesCached` is the one page read shared across this render
  // (COD-47) — the sidebar here, the page's own sidebar, and the related-pages
  // rail all draw on it through cache(). The nav listing derives from that
  // single corpus rather than walking the directory again: this layout wraps
  // every wiki route, so a second read would sit on the critical path of every
  // navigation.
  const loaded = await loadWikiPagesCached(wikiDir);
  const pages = await listPagesWithFrontmatter(wikiDir, loaded);
  return (
    <div className="relative flex min-h-0 min-w-0 max-w-full flex-1 overflow-hidden">
      <WikiSidebar pages={pages} />
      <div className="flex min-w-0 flex-1 flex-col pt-11 md:pt-0">{children}</div>
      <CommandPalette />
      {/* Mounted with the palette so Ask spans every reader route from one
          instance — its transcript is client state that must outlive a
          navigation (ADR-0052). */}
      <AskOverlay />
    </div>
  );
}
