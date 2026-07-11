import { redirect } from "next/navigation";
import { listPagesWithFrontmatter } from "@/lib/wiki/wiki-pages";
import { resolveAppWikiTarget } from "@/lib/wiki/target";
import { pageUrl } from "@/lib/wiki/page-url";

export const dynamic = "force-dynamic";

/**
 * The app has no landing page of its own — `/` drops the reader into the
 * wiki: the Overview page when one exists, else the first page, else the
 * Plan flow (the natural entry for an empty wiki).
 */
export default async function Home() {
  const { wikiDir } = await resolveAppWikiTarget();
  const pages = await listPagesWithFrontmatter(wikiDir);
  const overview = pages.find((p) => p.type === "overview");
  const landing = overview ?? pages[0];
  redirect(landing ? pageUrl(landing) : "/wiki/plan");
}
