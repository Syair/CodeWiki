/**
 * Baseline selection + report assembly for the catch-up surface (ADR-0012).
 * Shared by the `/api/catchup` route and the `/wiki/catchup` server page so
 * the "which commit is the baseline?" rule lives in exactly one place. The
 * delta engine (computeCatchup) stays pure and baseline-agnostic.
 *
 * Also assembles the review queue (ADR-0021) — the interactive form of the
 * "grown by agents" band — from the same single frontmatter pass.
 */

import { getCurrentProject } from "@/lib/projects/registry";
import { listSlugs, readPage } from "@/lib/wiki/read";
import { splitPage } from "@/lib/drift/frontmatter";
import {
  computeCatchup,
  modalGeneratedSha,
  type CatchupReport,
} from "./compute";
import {
  buildReviewQueue,
  excerptFromBody,
  type ReviewQueueItem,
  type ReviewQueueMeta,
} from "./review-queue";

export type BaselineSource = "marker" | "modal-sha" | "none";

export type LoadedCatchup = CatchupReport & {
  /** Where the baseline came from: the user's marker, the first-run modal
   * generated_at_sha, or nothing usable. */
  baselineSource: BaselineSource;
  lastReviewedAt: string | null;
  /** Ungated additive growth awaiting per-page review (ADR-0021). */
  reviewQueue: ReviewQueueItem[];
};

/** Read each page's catch-up-relevant frontmatter once: the modal-sha fallback
 * and the review queue both derive from this single pass. */
async function loadPageMetas(
  wikiDir: string,
): Promise<(ReviewQueueMeta & { generatedSha: string | null })[]> {
  const out: (ReviewQueueMeta & { generatedSha: string | null })[] = [];
  for (const slug of await listSlugs(wikiDir)) {
    try {
      const raw = await readPage(slug, wikiDir);
      const page = raw ? splitPage(raw.source) : null;
      if (!page) continue;
      out.push({
        id: page.frontmatter.id ?? null,
        slug,
        title: page.frontmatter.title,
        provenance: page.frontmatter.provenance ?? null,
        generatedAt: page.frontmatter.generated_at ?? null,
        parent: page.frontmatter.parent ?? null,
        excerpt: excerptFromBody(page.body),
        generatedSha: page.frontmatter.generated_at_sha ?? null,
      });
    } catch {
      // unreadable page — skip
    }
  }
  return out;
}

export async function loadCatchup(
  cwd: string,
  wikiDir: string,
): Promise<LoadedCatchup> {
  const project = await getCurrentProject();
  const metas = await loadPageMetas(wikiDir);

  let sinceSha: string | null = project?.lastReviewedSha ?? null;
  let baselineSource: BaselineSource = sinceSha ? "marker" : "none";
  if (!sinceSha) {
    const modal = modalGeneratedSha(metas.map((m) => m.generatedSha));
    if (modal) {
      sinceSha = modal;
      baselineSource = "modal-sha";
    }
  }

  const report = await computeCatchup(cwd, wikiDir, sinceSha);
  return {
    ...report,
    baselineSource,
    lastReviewedAt: project?.lastReviewedAt ?? null,
    reviewQueue: buildReviewQueue(
      metas,
      project?.reviewedPageIds ?? [],
      project?.lastReviewedAt ?? null,
    ),
  };
}

/**
 * The review queue alone (ADR-0021) — the cheap, git-free path the sidebar
 * badge uses to show a pending count without computing the full git delta.
 */
export async function loadReviewQueue(wikiDir: string): Promise<ReviewQueueItem[]> {
  const project = await getCurrentProject();
  const metas = await loadPageMetas(wikiDir);
  return buildReviewQueue(
    metas,
    project?.reviewedPageIds ?? [],
    project?.lastReviewedAt ?? null,
  );
}
