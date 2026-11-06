/**
 * The EvidencePack for one Ask question (COD-204): wiki sections retrieved
 * under the configured strategy (`hybrid` by default, `retrieval.ts`), then
 * selected under the configured budget at the source revision the question
 * is asked against.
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
    // The full sha, never an abbreviation: `--short` lengthens with the
    // clone's object count and `core.abbrev`, and the revision is hashed into
    // the packId, so one commit must name itself the same way in every clone.
    git.headFullSha(target.cwd).then(
      (answer) => (answer.ok ? answer.value : null),
      () => null,
    ),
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
 *
 * `tools: false` is Ask's degraded form (no tool channel, ADR-0052). Its
 * prompt forbids tool use, so the header must not ask for any.
 */
export function renderAskEvidence(pack: EvidencePack, opts: { tools: boolean }): string {
  if (!pack.items.length) return "";
  const intro = `CodeWiki pre-selected these wiki passages for the question: verbatim Page prose, best match first, within a ${pack.budgetTokens}-token budget.`;
  // The tool form's header is the one the COD-204 experiment ran with, kept
  // byte for byte; a summary note is added only when a summary is present.
  const guidance = opts.tools
    ? "Answer from them when they suffice, and quote them verbatim. Use the tools for anything they lack. A passage marked (truncated) continues on its Page."
    : "Answer from them and the retrieved passages, and quote them verbatim. A passage marked (truncated) continues on its Page, which you cannot read here: quote only what is shown.";
  // A summary is the candidate's stand-in, not Page prose, so a quote of it
  // cannot verify.
  const summaryNote = pack.items.some((item) => item.form === "summary")
    ? opts.tools
      ? " A passage marked (summary) is a stand-in, not Page prose: read its Page before quoting from it."
      : " A passage marked (summary) is a stand-in, not Page prose: do not quote it."
    : "";
  const lines = ["## Evidence pack", "", `${intro} ${guidance}${summaryNote}`, ""];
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
