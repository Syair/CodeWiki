import { notFound } from "next/navigation";
import { systemGit } from "@/lib/git";
import { extractH2Headings, readPage } from "@/lib/wiki/read";
import { listPagesWithFrontmatter } from "@/lib/wiki/wiki-pages";
import { loadWikiPagesCached } from "@/lib/wiki/wiki-index";
import { compilePage } from "@/lib/wiki/render";
import { resolveAppWikiTarget } from "@/lib/wiki/target";
import { checkPageDrift } from "@/lib/drift";
import { relatedPagesForReader } from "@/lib/wiki/related";
import { ReaderShell } from "@/components/wiki/reader-shell";

type Params = Promise<{ slug: string }>;

export default async function WikiPage({ params }: { params: Params }) {
  const { slug } = await params;
  const { cwd, wikiDir } = await resolveAppWikiTarget();
  const raw = await readPage(slug, wikiDir);
  if (!raw) notFound();

  const { content, frontmatter } = await compilePage(raw.source);
  // One page read shared with the layout sidebar and the related rail (COD-47).
  const loaded = await loadWikiPagesCached(wikiDir);
  const [pages, currentHeadSha, drift, related] = await Promise.all([
    listPagesWithFrontmatter(wikiDir, loaded),
    systemGit.headSha(cwd),
    // Drift never blocks the read experience — a failed check renders as
    // "unknown", not an error page.
    checkPageDrift(frontmatter, cwd).catch(() => null),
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
      drift={drift}
      related={related}
    >
      {content}
    </ReaderShell>
  );
}

export async function generateMetadata({ params }: { params: Params }) {
  const { slug } = await params;
  const { wikiDir } = await resolveAppWikiTarget();
  const raw = await readPage(slug, wikiDir);
  if (!raw) return { title: "Not found" };
  const { frontmatter } = await compilePage(raw.source);
  return { title: frontmatter.title };
}
