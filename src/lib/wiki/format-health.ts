/**
 * Format health — is a page file still valid wiki MDX? Distinct from drift
 * (ADR-0002), which asks whether the *code* a page cites changed; this asks
 * whether the *page itself* still parses.
 *
 * External agents edit `.codewiki/*.mdx` directly — the MCP surface
 * (ADR-0020) or any tool the user points at the directory. A bad edit can
 * corrupt the YAML frontmatter, introduce components outside the locked
 * vocabulary, or leave MDX that no longer compiles, and such a page can't be
 * rendered by the reader at all. Detection reuses the exact two gates a
 * generated page must pass before it is accepted (ADR-0007):
 * `validateComponents` + `compilePage` — "malformed" means "would not have
 * passed generation".
 *
 * Repair is the reformat flow: `generatePage({ reformat: true })` feeds the
 * broken source back to an agent for a format-only repair that preserves the
 * page's content.
 */

import { validateComponents } from "./validate";
import { compilePage } from "./render";
import { loadWikiPages } from "./wiki-pages";
import { parseFrontmatterScalars } from "./read";
import { PROVENANCE, type Provenance } from "./schema";

export type FormatCheck = { ok: true } | { ok: false; errors: string[] };

/**
 * Run one page source through the generation-time validation gates. Collects
 * errors from both gates — the component allowlist scan and the MDX
 * compile + frontmatter parse — so a reformat prompt can name everything
 * wrong at once instead of revealing one failure per attempt.
 */
export async function checkPageFormat(source: string): Promise<FormatCheck> {
  const errors: string[] = [];
  const comp = validateComponents(source);
  if (!comp.ok) errors.push(...comp.errors);
  try {
    await compilePage(source);
  } catch (err) {
    errors.push(err instanceof Error ? err.message : String(err));
  }
  return errors.length === 0 ? { ok: true } : { ok: false, errors };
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
