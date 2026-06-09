import { notFound } from "next/navigation";
import { exec as execCb } from "node:child_process";
import { promisify } from "node:util";
import {
  extractH2Headings,
  listPagesWithFrontmatter,
  readPage,
} from "@/lib/wiki/read";
import { compilePage } from "@/lib/wiki/render";
import { getTargetCwd } from "@/lib/wiki/target";
import { checkPageDrift } from "@/lib/drift";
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
  const cwd = await getTargetCwd();
  const raw = await readPage(slug, cwd);
  if (!raw) notFound();

  const { content, frontmatter } = await compilePage(raw.source);
  const [pages, currentHeadSha, drift] = await Promise.all([
    listPagesWithFrontmatter(cwd),
    getHeadSha(cwd),
    // Drift never blocks the read experience — a failed check renders as
    // "unknown", not an error page.
    checkPageDrift(frontmatter, cwd).catch(() => null),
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
    >
      {content}
    </ReaderShell>
  );
}

export async function generateMetadata({ params }: { params: Params }) {
  const { slug } = await params;
  const raw = await readPage(slug, await getTargetCwd());
  if (!raw) return { title: "Not found" };
  const { frontmatter } = await compilePage(raw.source);
  return { title: frontmatter.title };
}
