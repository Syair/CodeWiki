/**
 * Baseline selection + report assembly for the catch-up surface (ADR-0012).
 * Shared by the `/api/catchup` route and the `/wiki/catchup` server page so
 * the "which commit is the baseline?" rule lives in exactly one place. The
 * delta engine (computeCatchup) stays pure and baseline-agnostic.
 *
 * Also assembles the review queue (ADR-0021) — the interactive form of the
 * "grown by agents" band — from the same single frontmatter pass.
 */

import type { Project } from "@/lib/projects/registry";
import { loadWikiPages, type LoadedPage } from "@/lib/wiki/wiki-pages";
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
  preloaded?: LoadedPage[],
): Promise<(ReviewQueueMeta & { generatedSha: string | null })[]> {
  const out: (ReviewQueueMeta & { generatedSha: string | null })[] = [];
  for (const page of preloaded ?? (await loadWikiPages(wikiDir))) {
    const fm = page.frontmatter;
    if (!fm || page.body === null) continue;
    out.push({
      id: fm.id ?? null,
      slug: page.slug,
      title: fm.title,
      provenance: fm.provenance ?? null,
      generatedAt: fm.generated_at ?? null,
      parent: fm.parent ?? null,
      excerpt: excerptFromBody(page.body),
      generatedSha: fm.generated_at_sha ?? null,
    });
  }
  return out;
}

export async function loadCatchup(
  cwd: string,
  wikiDir: string,
  project?: Readonly<Project>,
): Promise<LoadedCatchup> {
  const pages = await loadWikiPages(wikiDir);
  const metas = await loadPageMetas(wikiDir, pages);

  let sinceSha: string | null = project?.lastReviewedSha ?? null;
  let baselineSource: BaselineSource = sinceSha ? "marker" : "none";
  if (!sinceSha) {
    const modal = modalGeneratedSha(metas.map((m) => m.generatedSha));
    if (modal) {
      sinceSha = modal;
      baselineSource = "modal-sha";
    }
  }

  const report = await computeCatchup(cwd, wikiDir, sinceSha, { pages });
  return {
    ...report,
    baselineSource,
    lastReviewedAt: project?.lastReviewedAt ?? null,
    reviewQueue: buildReviewQueue(
      metas,
      project?.reviewedPageIds ?? [],
      project?.lastReviewedAt ?? null,
      project?.reviewQueueBaselineIds,
    ),
  };
}

/**
 * The review queue alone (ADR-0021) — the cheap, git-free path the sidebar
 * badge uses to show a pending count without computing the full git delta.
 *
 * Pass `pages` to reuse the caller's corpus read (COD-47). The wiki layout
 * wraps every reader route and needs both this and the nav listing, so an
 * independent read here doubled the directory walk on every navigation.
 */
export async function loadReviewQueue(
  wikiDir: string,
  pages?: LoadedPage[],
  project?: Readonly<Project>,
): Promise<ReviewQueueItem[]> {
  const metas = await loadPageMetas(wikiDir, pages);
  return buildReviewQueue(
    metas,
    project?.reviewedPageIds ?? [],
    project?.lastReviewedAt ?? null,
    project?.reviewQueueBaselineIds,
  );
}
