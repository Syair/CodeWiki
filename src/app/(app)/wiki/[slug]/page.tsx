import { notFound } from "next/navigation";
import { exec as execCb } from "node:child_process";
import { promisify } from "node:util";
import {
  extractH2Headings,
  listPagesWithFrontmatter,
  readPage,
} from "@/lib/wiki/read";
import { loadWikiPagesCached } from "@/lib/wiki/wiki-index";
import { compilePage } from "@/lib/wiki/render";
import { resolveAppWikiTarget } from "@/lib/wiki/target";
import { checkPageDrift } from "@/lib/drift";
import { relatedPagesForReader } from "@/lib/wiki/related";
import { ReaderShell } from "@/components/wiki/reader-shell";

const exec = promisify(execCb);

type Params = Promise<{ slug: string }>;

async function getHeadSha(cwd: string): Promise<string | null> {
  try {
    const { stdout } = await exec("git rev-parse --short HEAD", { cwd });
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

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
    getHeadSha(cwd),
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
