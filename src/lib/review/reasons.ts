/**
 * The one wording of why a source listed a candidate, shared by the workbench
 * and the Agent prompt so a reviewer and the Agent read the same reason. Pure,
 * no server imports: the client bundles it.
 */

import type { CandidateEvidence, ChangedFile } from "./types";

/** Candidates explained without being asked, in list order; the rest wait for a click. */
export const AUTO_EXPLAIN_COUNT = 3;

export const SOURCE_LABEL: Record<CandidateEvidence["source"], string> = {
  "shared-page": "Shared Page",
  import: "Import mention",
  occurrence: "Occurrence",
};

const list = (items: readonly string[]) => items.map((s) => `\`${s}\``).join(", ");

/** One sentence: what this piece of evidence says, and only that. */
export function describeEvidence(e: CandidateEvidence): string {
  switch (e.source) {
    case "shared-page":
      // A Shared Page says the units are described together, never that one calls the other (ADR-0072).
      return `Page "${e.page.title}" describes it together with ${list(e.triggers)} (read through its ${e.citations === "body" ? "body Citations" : "stored References"}).`;
    case "import":
      return `\`${e.importer}\` imports \`${e.changedFile}\` and names ${list(e.names)}.`;
    case "occurrence":
      return `Line ${e.line} ${e.kind === "use" ? "uses" : "matches"} the name \`${e.name}\` (${e.support === "syntax" ? "syntax-checked" : "text match only, may be a different binding"}).`;
  }
}

/** What a changed file's analysis covered, for the full change list. */
export function describeChange(change: ChangedFile): string {
  if (!change.symbols) return change.status;
  const parts = [
    change.symbols.changed.length ? `${change.symbols.changed.length} changed` : "",
    change.symbols.added.length ? `${change.symbols.added.length} added` : "",
    change.symbols.removed.length ? `${change.symbols.removed.length} removed` : "",
  ].filter(Boolean);
  return parts.length ? `${change.status}: ${parts.join(", ")}` : change.status;
}
