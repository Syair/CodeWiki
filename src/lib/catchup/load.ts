/**
 * Baseline selection + report assembly for the catch-up surface (ADR-0012).
 * Shared by the `/api/catchup` route and the `/wiki/catchup` server page so
 * the "which commit is the baseline?" rule lives in exactly one place. The
 * delta engine (computeCatchup) stays pure and baseline-agnostic.
 */

import { getCurrentProject } from "@/lib/projects/registry";
import { listSlugs, readPage } from "@/lib/wiki/read";
import { splitPage } from "@/lib/drift/frontmatter";
import {
  computeCatchup,
  modalGeneratedSha,
  type CatchupReport,
} from "./compute";

export type BaselineSource = "marker" | "modal-sha" | "none";

export type LoadedCatchup = CatchupReport & {
  /** Where the baseline came from: the user's marker, the first-run modal
   * generated_at_sha, or nothing usable. */
  baselineSource: BaselineSource;
  lastReviewedAt: string | null;
};

/** All pages' generated_at_sha, for the first-run modal-sha fallback. */
async function generatedShas(cwd: string): Promise<(string | null)[]> {
  const out: (string | null)[] = [];
  for (const slug of await listSlugs(cwd)) {
    try {
      const raw = await readPage(slug, cwd);
      const page = raw ? splitPage(raw.source) : null;
      out.push(page?.frontmatter.generated_at_sha ?? null);
    } catch {
      out.push(null);
    }
  }
  return out;
}

export async function loadCatchup(cwd: string): Promise<LoadedCatchup> {
  const project = await getCurrentProject();

  let sinceSha: string | null = project?.lastReviewedSha ?? null;
  let baselineSource: BaselineSource = sinceSha ? "marker" : "none";
  if (!sinceSha) {
    const modal = modalGeneratedSha(await generatedShas(cwd));
    if (modal) {
      sinceSha = modal;
      baselineSource = "modal-sha";
    }
  }

  const report = await computeCatchup(cwd, sinceSha);
  return {
    ...report,
    baselineSource,
    lastReviewedAt: project?.lastReviewedAt ?? null,
  };
}
