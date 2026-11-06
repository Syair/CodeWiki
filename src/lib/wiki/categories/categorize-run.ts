/**
 * The Categorization operation (COD-173, ADR-0032).
 *
 * `rebalanceCategories` is the engine; this is the *operation* around it — the
 * short recipe that has to run before the Agent sees anything, and the
 * preconditions that make the run meaningful:
 *
 *   1. A git HEAD must exist. Every Page the rebalance writes is stamped with a
 *      Freshness anchor, and without a commit to anchor to there is nothing
 *      honest to stamp.
 *   2. Legacy overview Pages are stamped as explicit Areas first, so the Agent
 *      draws Categories over the real top-level candidate set rather than over
 *      whatever the migration has not reached yet.
 *
 * That recipe lived twice — in the HTTP route and in `scripts/categorize-wiki`
 * — kept in step by a comment asking each side to remember the other. It lives
 * here now: the route, the script, and Planning's first pass and Summary retry
 * are all adapters over it.
 */

import type { Agent } from "@/lib/agents/agent";
import { systemGit, type GitPort } from "@/lib/git";
import type { CallerAuthority } from "@/lib/wiki/publication/caller-authority";
import { ensureRoles } from "@/lib/wiki/store/routing-map";
import { rebalanceCategories, type RebalanceResult } from "./category-service";
import type { Role } from "@/lib/wiki/page/schema";

export type CategorizationResult =
  | { ok: false; reason: "no-git"; message: string }
  | {
      ok: true;
      /** Areas stamped by the role migration before the Agent ran. */
      stamped: { slug: string; role: Role }[];
      rebalance: RebalanceResult;
    };

export async function runCategorization(input: {
  /** Source root: the WikiTarget half Publication anchors against. */
  cwd: string;
  wikiDir: string;
  agent: Agent;
  /**
   * Who the run acts for (ADR-0059): the web app passes its person's
   * authority, and `pnpm categorize` a human's only on an interactive
   * terminal, so a CI or piped run persists no detected policy.
   */
  authority: CallerAuthority;
  git?: GitPort;
  signal?: AbortSignal;
  onChunk?: (chunk: string) => void;
}): Promise<CategorizationResult> {
  const git = input.git ?? systemGit;
  const head = await git.headSha(input.cwd);
  if (!head.ok) {
    return {
      ok: false,
      reason: "no-git",
      message:
        head.cause === "git-timed-out"
          ? `Categorization requires a git repository with a HEAD commit, and git did not ` +
            `answer in time reading HEAD in ${input.cwd}. Retry.`
          : `Categorization requires a git repository with a HEAD commit (${input.cwd} has none).`,
    };
  }

  const stamped = await ensureRoles(input.wikiDir);
  const rebalance = await rebalanceCategories({
    wikiDir: input.wikiDir,
    agent: input.agent,
    cwd: input.cwd,
    authority: input.authority,
    ...(input.git ? { git: input.git } : {}),
    ...(input.signal ? { signal: input.signal } : {}),
    ...(input.onChunk ? { onChunk: input.onChunk } : {}),
  });
  return { ok: true, stamped, rebalance };
}

/**
 * What a finished run means for the Pages it shelved: the new Category to land
 * on, if the pass minted one, or why the Pages stay un-shelved. One reading for
 * the batch's first pass and the Summary retry, so they cannot disagree.
 */
export function categorizationOutcome(
  run: CategorizationResult,
): { ok: true; landing?: string } | { ok: false; error: string } {
  if (!run.ok) return { ok: false, error: run.message };
  if (!run.rebalance.ok) return { ok: false, error: run.rebalance.error };
  const landing =
    run.rebalance.status === "applied" ? run.rebalance.created[0]?.slug : undefined;
  return { ok: true, ...(landing ? { landing } : {}) };
}
