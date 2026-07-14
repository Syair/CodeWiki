import { redirect } from "next/navigation";
import { listPagesWithFrontmatter } from "@/lib/wiki/wiki-pages";
import { resolveAppWikiTarget } from "@/lib/wiki/target";
import { pageUrl } from "@/lib/wiki/page-url";

export const dynamic = "force-dynamic";

/**
 * The app has no landing page of its own — `/` drops the reader into the
 * wiki at the top of the forest: a root `overview` (a Category shelf or the
 * whole-codebase Overview) when one exists, else any overview, else the first
 * page, else the Plan flow (the natural entry for an empty wiki).
 *
 * The root filter matters since ADR-0032: Areas are `overview`s too, but once
 * categorized they are nested — landing must prefer a root shelf, not drop the
 * reader into some arbitrary Area mid-forest.
 */
export default async function Home() {
  const { wikiDir } = await resolveAppWikiTarget();
  const pages = await listPagesWithFrontmatter(wikiDir);
  const overviews = pages.filter((p) => p.type === "overview");
  const landing =
    overviews.find((p) => !p.parent) ?? overviews[0] ?? pages[0];
  redirect(landing ? pageUrl(landing) : "/wiki/plan");
}
