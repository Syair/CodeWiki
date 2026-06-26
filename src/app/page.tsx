import { redirect } from "next/navigation";
import { listPagesWithFrontmatter } from "@/lib/wiki/read";
import { getTargetCwd, getWikiDir } from "@/lib/wiki/target";

export const dynamic = "force-dynamic";

/**
 * The app has no landing page of its own — `/` drops the reader into the
 * wiki: the Overview page when one exists, else the first page, else the
 * Plan flow (the natural entry for an empty wiki).
 */
export default async function Home() {
  const pages = await listPagesWithFrontmatter(await getWikiDir(await getTargetCwd()));
  const overview = pages.find((p) => p.type === "overview");
  const landing = overview ?? pages[0];
  redirect(landing ? `/wiki/${landing.slug}` : "/wiki/plan");
}
