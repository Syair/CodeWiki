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
  agentGrownSince,
  type CatchupReport,
  type AgentGrownPage,
} from "./compute";

export type BaselineSource = "marker" | "modal-sha" | "none";

export type LoadedCatchup = CatchupReport & {
  /** Where the baseline came from: the user's marker, the first-run modal
   * generated_at_sha, or nothing usable. */
  baselineSource: BaselineSource;
  lastReviewedAt: string | null;
  /** Pages an agent grew via expand since the baseline (ADR-0014). */
  agentGrown: AgentGrownPage[];
};

type PageMeta = {
  slug: string;
  title: string;
  provenance: string | null;
  generatedAt: string | null;
  generatedSha: string | null;
};

/** Read each page's catch-up-relevant frontmatter once: the modal-sha fallback
 * and the agent-grown band both derive from this single pass. */
async function loadPageMetas(cwd: string): Promise<PageMeta[]> {
  const out: PageMeta[] = [];
  for (const slug of await listSlugs(cwd)) {
    try {
      const raw = await readPage(slug, cwd);
      const page = raw ? splitPage(raw.source) : null;
      if (!page) continue;
      out.push({
        slug,
        title: page.frontmatter.title,
        provenance: page.frontmatter.provenance ?? null,
        generatedAt: page.frontmatter.generated_at ?? null,
        generatedSha: page.frontmatter.generated_at_sha ?? null,
      });
    } catch {
      // unreadable page — skip
    }
  }
  return out;
}

export async function loadCatchup(cwd: string): Promise<LoadedCatchup> {
  const project = await getCurrentProject();
  const metas = await loadPageMetas(cwd);

  let sinceSha: string | null = project?.lastReviewedSha ?? null;
  let baselineSource: BaselineSource = sinceSha ? "marker" : "none";
  if (!sinceSha) {
    const modal = modalGeneratedSha(metas.map((m) => m.generatedSha));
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
    agentGrown: agentGrownSince(metas, project?.lastReviewedAt ?? null),
  };
}
