/**
 * Format health — is a page file still valid wiki MDX? Distinct from drift,
 * which asks whether the *code* a page cites changed; this asks
 * whether the *page itself* still parses.
 *
 * External agents edit `.codewiki/*.mdx` directly — the MCP surface or any
 * tool the user points at the directory. A bad edit can
 * corrupt the YAML frontmatter, introduce components outside the locked
 * vocabulary, leave MDX that no longer compiles, or author a Mermaid chart
 * whose grammar fails only in the client renderer. Detection reuses the exact
 * renderability gate a generated page must pass before it is accepted:
 * "malformed" means "would not have passed generation".
 *
 * Repair is the reformat flow: `regeneratePage({ reformat: true })` feeds the
 * broken source back to an agent for a format-only repair that preserves the
 * page's content.
 */

import { createHash } from "node:crypto";
import { mapBounded } from "@/lib/util/async";
import { LruMap, memoAsync } from "@/lib/util/memo";
import { productionMemo } from "@/lib/util/process-global";
import { checkPageRenderability } from "@/lib/wiki/page/renderability";
import { loadWikiPages, type LoadedPage } from "./wiki-pages";
import { listPageFiles } from "./read";
import { parseFrontmatterScalars } from "@/lib/wiki/page/frontmatter";
import { PROVENANCE, type Provenance } from "@/lib/wiki/page/schema";

type FormatCheck = { ok: true } | { ok: false; errors: string[] };

/**
 * Process-level, content-keyed memo for the format verdict (COD-perf), in the
 * discipline of `parseRead` (wiki-pages.ts) and `compilePageCached`
 * (compile-cache.ts). The renderability gate is a full MDX compile plus
 * validation-tree materialization plus Mermaid parse — the same work
 * compile-cache.ts names the dominant per-request cost of the reader route —
 * and the drift dashboard sweeps the entire corpus through it on every load.
 * The verdict is a pure function of the page *source*, so the key is a hash of
 * the bytes — never time or mtime: a byte-identical page reuses its verdict,
 * any edit hashes to a new key and recomputes; nothing stale can be served.
 * `ok: false` verdicts are memoized for the same purity reason; only a
 * *rejected* check is evicted (compile-cache's rule) — a throw here is
 * infrastructure, not a property of the source. Holding the in-flight promise
 * dedupes concurrent checks of identical sources.
 *
 * The memo sits at this seam, not inside `checkPageRenderability`: the direct
 * renderability callers (generation, refresh, the save gate) validate fresh
 * one-shot agent output and consume the returned `frontmatter` object — caching
 * there would alias a mutable object across callers, exactly what `parseRead`'s
 * write-view exclusion exists to prevent. The verdict cached here is only the
 * boolean and error strings, deep-frozen so every hit can hand out the same
 * object: callers today only read or spread `errors`, and the freeze turns a
 * future mutation into a loud TypeError instead of corrupting later hits.
 */
const FORMAT_CACHE_MAX = 512;
// A State chart's owner is checked in both the reader and the search
// route. Share only the frozen verdict, never the React component tree.
const formatCache = productionMemo("wiki.page-format", () => new LruMap<string, Promise<FormatCheck>>(FORMAT_CACHE_MAX));

/**
 * Run one page source through the generation-time renderability gate so a
 * reformat prompt can name component, MDX/frontmatter, and Mermaid grammar
 * errors before an Agent attempts a repair.
 */
export async function checkPageFormat(source: string): Promise<FormatCheck> {
  const key = createHash("sha1").update(source).digest("hex");
  return memoAsync(formatCache, key, () =>
    checkPageRenderability(source).then((result): FormatCheck => {
      if (result.ok) return Object.freeze({ ok: true as const });
      const errors = [...result.errors];
      Object.freeze(errors);
      return Object.freeze({ ok: false as const, errors });
    }),
  );
}

/** Test/diagnostic hook. */
export function _clearFormatCheckCache(): void {
  formatCache.clear();
}

export type MalformedPage = {
  id: string | null;
  slug: string;
  /** Best-effort title (lenient scalar parse), falling back to the slug. */
  title: string;
  errors: string[];
};

/** How many pages compile concurrently — drift's SWEEP_CONCURRENCY sizing.
 *  Safe to fan out: the one shared-state hazard, Mermaid's mutable module
 *  config, is already serialized behind `parseTail` (renderability.ts). */
const FORMAT_SWEEP_CONCURRENCY = 8;

/**
 * Sweep every page in the wiki through {@link checkPageFormat} and return the
 * ones that fail — the drift dashboard's "malformed" section. Pages that pass
 * are omitted; an empty result means every file still parses.
 *
 * Pass `pages` to reuse a corpus the caller already read (COD-47): the drift
 * dashboard runs this beside two other whole-corpus consumers, and each
 * reading the directory for itself cost three walks of the same bytes.
 */
export async function checkAllPagesFormat(
  wikiDir: string,
  preloaded?: LoadedPage[],
): Promise<MalformedPage[]> {
  const pages = preloaded ?? (await loadWikiPages(wikiDir));
  const checks = await mapBounded(pages, FORMAT_SWEEP_CONCURRENCY, (page) =>
    checkPageFormat(page.source),
  );

  const out: MalformedPage[] = [];
  for (let i = 0; i < pages.length; i++) {
    const check = checks[i];
    if (check.ok) continue;
    const page = pages[i];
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
  // Files that the read seam cannot address (including `Auth.MDX` on a
  // case-sensitive filesystem) are health failures too. `listPageFiles` is
  // the source of truth for the explicit skip reason, so they are never
  // silently absent from the drift/format surface.
  const skipped = (await listPageFiles(wikiDir)).skipped;
  for (const file of skipped) {
    out.push({
      id: null,
      slug: file.name,
      title: file.name,
      errors: [
        `Skipped page file "${file.name}" (${file.reason}); rename it to a canonical lowercase .mdx page filename.`,
      ],
    });
  }
  return out;
}

/** Identity scalars pulled leniently from a page whose YAML may be corrupt. */
type SalvagedIdentity = {
  id: string | null;
  parent: string | null;
  provenance: Provenance | null;
};

/**
 * Recover a page's immutable identity from frontmatter the strict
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
