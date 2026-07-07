import { notFound } from "next/navigation";
import { systemGit } from "@/lib/git";
import {
  extractH2Headings,
  parseFrontmatterScalars,
  readPage,
} from "@/lib/wiki/read";
import { listPagesWithFrontmatter } from "@/lib/wiki/wiki-pages";
import { loadWikiPagesCached } from "@/lib/wiki/wiki-index";
import { compilePage, type CompiledPage } from "@/lib/wiki/render";
import { validateComponents } from "@/lib/wiki/validate";
import { resolveAppWikiTarget } from "@/lib/wiki/target";
import { checkPageDrift } from "@/lib/drift";
import { relatedPagesForReader } from "@/lib/wiki/related";
import { ReaderShell } from "@/components/wiki/reader-shell";
import { MalformedPageView } from "@/components/wiki/malformed-page";

type Params = Promise<{ slug: string }>;

export default async function WikiPage({ params }: { params: Params }) {
  const { slug } = await params;
  const { cwd, wikiDir } = await resolveAppWikiTarget();
  const raw = await readPage(slug, wikiDir);
  if (!raw) notFound();

  // An externally-edited page can stop being valid wiki MDX; that must never
  // crash the reader. Run the same two gates as `checkPageFormat` (ADR-0007)
  // — the component allowlist scan catches rogue components, which compile
  // fine but throw mid-React-render, and the compile catches broken
  // frontmatter/MDX. On failure, fall back to the malformed view, which names
  // what's wrong and offers the one-click reformat repair.
  const componentCheck = validateComponents(raw.source);
  let compiled: CompiledPage | null = null;
  let compileError: string | null = null;
  try {
    compiled = await compilePage(raw.source);
  } catch (err) {
    compileError = err instanceof Error ? err.message : String(err);
  }
  if (!componentCheck.ok || compiled === null) {
    const errors = [
      ...(componentCheck.ok ? [] : componentCheck.errors),
      ...(compileError ? [compileError] : []),
    ];
    return <MalformedPageView slug={raw.slug} errors={errors} source={raw.source} />;
  }
  const { content, frontmatter } = compiled;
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
  try {
    const { frontmatter } = await compilePage(raw.source);
    return { title: frontmatter.title };
  } catch {
    // Malformed page — the body renders the reformat view; salvage a title.
    return { title: parseFrontmatterScalars(raw.source).title ?? slug };
  }
}
