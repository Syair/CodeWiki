/**
 * Format health — is a page file still valid wiki MDX? Distinct from drift
 * (ADR-0002), which asks whether the *code* a page cites changed; this asks
 * whether the *page itself* still parses.
 *
 * External agents edit `.codewiki/*.mdx` directly — the MCP surface
 * (ADR-0020) or any tool the user points at the directory. A bad edit can
 * corrupt the YAML frontmatter, introduce components outside the locked
 * vocabulary, leave MDX that no longer compiles, or author a Mermaid chart
 * whose grammar fails only in the client renderer. Detection reuses the exact
 * renderability gate a generated page must pass before it is accepted
 * (ADR-0007): "malformed" means "would not have passed generation".
 *
 * Repair is the reformat flow: `generatePage({ reformat: true })` feeds the
 * broken source back to an agent for a format-only repair that preserves the
 * page's content.
 */

import { checkPageRenderability } from "./renderability";
import { loadWikiPages } from "./wiki-pages";
import { parseFrontmatterScalars } from "./read";
import { PROVENANCE, type Provenance } from "./schema";

export type FormatCheck = { ok: true } | { ok: false; errors: string[] };

/**
 * Run one page source through the generation-time renderability gate so a
 * reformat prompt can name component, MDX/frontmatter, and Mermaid grammar
 * errors before an Agent attempts a repair.
 */
export async function checkPageFormat(source: string): Promise<FormatCheck> {
  const result = await checkPageRenderability(source);
  return result.ok ? { ok: true } : result;
}

export type MalformedPage = {
  id: string | null;
  slug: string;
  /** Best-effort title (lenient scalar parse), falling back to the slug. */
  title: string;
  errors: string[];
};

/**
 * Sweep every page in the wiki through {@link checkPageFormat} and return the
 * ones that fail — the drift dashboard's "malformed" section. Pages that pass
 * are omitted; an empty result means every file still parses.
 */
export async function checkAllPagesFormat(wikiDir: string): Promise<MalformedPage[]> {
  const out: MalformedPage[] = [];
  for (const page of await loadWikiPages(wikiDir)) {
    const check = await checkPageFormat(page.source);
    if (check.ok) continue;
    const scalars = parseFrontmatterScalars(page.source);
    const title =
      page.frontmatter?.title ??
      scalars.title ??
      page.slug;
    out.push({
      id: page.id ?? scalars.id ?? null,
      slug: page.slug,
      title,
      errors: check.errors,
    });
  }
  return out;
}

/** Identity scalars pulled leniently from a page whose YAML may be corrupt. */
export type SalvagedIdentity = {
  id: string | null;
  parent: string | null;
  provenance: Provenance | null;
};

/**
 * Recover a page's immutable identity (ADR-0013) from frontmatter the strict
 * parser rejects. `parseFrontmatterScalars` is line-based, so an `id:` line
 * usually survives even when the YAML as a whole no longer parses — and a
 * salvaged id means the repaired page keeps every inbound cross-link instead
 * of minting a new identity and orphaning them. Provenance is validated
 * against the known vocabulary; a mangled value degrades to null rather than
 * stamping garbage.
 */
export function salvageIdentity(source: string): SalvagedIdentity {
  const scalars = parseFrontmatterScalars(source);
  const provenance = PROVENANCE.includes(scalars.provenance as Provenance)
    ? (scalars.provenance as Provenance)
    : null;
  return {
    id: scalars.id ?? null,
    parent: scalars.parent ?? null,
    provenance,
  };
}
