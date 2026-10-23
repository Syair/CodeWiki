/**
 * Frontmatter a writing Agent no longer authors (ADR-0057). Whatever CodeWiki
 * can compute is computed: provenance stamps come from the Freshness anchor
 * resolved before the run, and `references` is derived from the body's
 * `<Citation>` tags exactly as Direct authoring does (ADR-0027). A computed
 * field cannot be hallucinated, drift out of step with the body, or cost
 * output time.
 */

import { joinPage, splitPageRaw } from "@/lib/drift/frontmatter";
import { deriveReferences } from "@/lib/wiki/citations/citation-references";
import { referenceUnitKey, type Reference } from "@/lib/wiki/page/schema";

export type CodeOwnedStamps = {
  generatedAtSha: string;
  generatedAt: string;
  agentId: string;
  agentVersion?: string | null;
  /**
   * References an existing Page already carried. Reformat is a
   * content-preserving repair, so a legacy Page's frontmatter-only References
   * survive it; fresh generation passes none.
   */
  preserveReferences?: readonly Reference[];
};

/**
 * Overwrite the code-owned fields of generated MDX. Citation parse errors are
 * returned as validation errors so they ride the ordinary validation retry.
 * Unparseable frontmatter is passed through untouched for the renderability
 * gate to report.
 */
export function applyCodeOwnedFrontmatter(
  source: string,
  stamps: CodeOwnedStamps,
): { ok: true; source: string } | { ok: false; errors: string[] } {
  // Raw, not schema-validated: the Agent no longer writes `generated_at_sha`,
  // which the schema requires, so validation must follow this stamping.
  const page = splitPageRaw(source);
  if (!page) return { ok: true, source };
  const derived = deriveReferences(page.body);
  if (derived.errors.length > 0) return { ok: false, errors: derived.errors };

  const references: Reference[] = [...derived.references];
  const seen = new Set(references.map(referenceUnitKey));
  for (const ref of stamps.preserveReferences ?? []) {
    const key = referenceUnitKey(ref);
    if (seen.has(key)) continue;
    seen.add(key);
    // Hashes are recaptured at publication; carrying stale ones would lie.
    const { path } = ref;
    references.push(
      ref.kind === "symbol" ? { kind: "symbol", path, symbol: ref.symbol }
        : ref.kind === "lines" ? { kind: "lines", path, lines: ref.lines }
        : { kind: "file", path },
    );
  }

  page.data.generated_at_sha = stamps.generatedAtSha;
  page.data.generated_at = stamps.generatedAt;
  page.data.generated_by = { agent_id: stamps.agentId, version: stamps.agentVersion ?? null };
  page.data.references = references;
  return { ok: true, source: joinPage(page.data, page.body) };
}
