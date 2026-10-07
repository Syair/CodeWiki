/**
 * The EvidencePack for one Ask question (COD-204): wiki sections retrieved
 * lexically, then selected under the configured budget at the source
 * revision the question is asked against.
 */

import { systemGit, type GitPort } from "@/lib/git";
import { selectEvidencePack, type EvidencePack, type EvidenceSelectionConfig } from "./pack";
import { DEFAULT_RETRIEVAL_STRATEGY, retrieveWikiCandidates, type RetrievalStrategy } from "./retrieval";
import { loadWikiSections } from "./wiki-candidates";

export type AskEvidenceOptions = {
  config?: Partial<EvidenceSelectionConfig>;
  /** Candidates the retriever may return; its own default otherwise. */
  candidateCap?: number;
  /** The retrieval strategy (COD-207); {@link DEFAULT_RETRIEVAL_STRATEGY} by default. */
  strategy?: RetrievalStrategy;
};

export async function askEvidencePack(
  target: { cwd: string; wikiDir: string },
  question: string,
  options: AskEvidenceOptions = {},
  git: GitPort = systemGit,
): Promise<EvidencePack> {
  const [{ sections, wikiDigest }, sha] = await Promise.all([
    loadWikiSections(target.wikiDir),
    git.headSha(target.cwd).catch(() => null),
  ]);
  const { candidates, retrieval } = retrieveWikiCandidates(
    options.strategy ?? DEFAULT_RETRIEVAL_STRATEGY,
    { sections, digest: wikiDigest },
    question,
    options.candidateCap !== undefined ? { cap: options.candidateCap } : {},
  );
  return selectEvidencePack({
    task: { workflow: "qa", query: question },
    revision: { sha, wiki: wikiDigest },
    retrieval,
    candidates,
    ...(options.config ? { config: options.config } : {}),
  });
}

/**
 * The pack as a prompt section: each item under its Page slug, title and
 * heading, verbatim, best first. The header states the budget and that a
 * truncated item is cut, so the model knows to read the Page for the rest.
 */
export function renderAskEvidence(pack: EvidencePack): string {
  if (!pack.items.length) return "";
  const lines = [
    "## Evidence pack",
    "",
    `CodeWiki pre-selected these wiki passages for the question: verbatim Page prose, best match first, within a ${pack.budgetTokens}-token budget. Answer from them when they suffice, and quote them verbatim. Use the tools for anything they lack. A passage marked (truncated) continues on its Page.`,
    "",
  ];
  for (const item of pack.items) {
    const { slug, title, heading } = item.location;
    lines.push(
      `### [${slug ?? item.id}] ${title ?? ""}${heading ? ` › ${heading}` : ""}${item.form === "truncated" ? " (truncated)" : item.form === "summary" ? " (summary)" : ""}`,
      "",
      item.text,
      "",
    );
  }
  return lines.join("\n");
}
