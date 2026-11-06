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
 * here now, and both are adapters over it.
 */

import type { Agent } from "@/lib/agents/agent";
import { systemGit, type GitPort } from "@/lib/git";
import type { CallerAuthority } from "./caller-authority";
import { ensureRoles } from "./routing-map";
import { rebalanceCategories, type RebalanceResult } from "./category-service";
import type { Role } from "./schema";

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
