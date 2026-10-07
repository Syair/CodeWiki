/**
 * Symbol indexing and selection — the half of tree-sitter resolution that turns
 * a parsed file into "every declaration, by name" and then answers which one a
 * Reference means.
 *
 * `treesitter.ts` owns the WASM runtime and hands over a parsed root;
 * `languages.ts` owns the per-grammar decisions; this module owns the index,
 * its process-level memo, and the disambiguation rule.
 */

import { createHash } from "node:crypto";
import type { Node } from "web-tree-sitter";
import { declarationName, FUNCTION_SCOPE_TYPES, hashTarget, signatureOf, SKIP_SUBTREES } from "./languages";
import { MAX_CITED_FILE_BYTES } from "./read-source";
import type { ResolvedSymbol } from "./symbol";
import { withTree, type LangId } from "./treesitter";

/**
 * The **SymbolResolver** seam (COD-45): resolve a symbol name to its current
 * declaration, or null if it's gone. `check.ts` takes one of these injected
 * (defaulting to {@link defaultSymbolResolver}) so the drift rule can be tested
 * against a fake; `capture.ts` and `repair.ts` use the canonical const directly.
 */
export type SymbolResolver = (
  source: string,
  lang: LangId,
  symbol: string,
  /**
   * The cited file's project-relative path, when the caller knows it. Purely a
   * stable identity for resolvers that memoize per file (the drift sweep) —
   * resolution itself depends only on `source`/`lang`/`symbol`.
   */
  path?: string,
) => Promise<ResolvedSymbol | null>;

/** Deterministic guard used when callers bypass the project-file reader. */
export class OversizedSourceError extends Error {
  readonly bytes: number;
  readonly limit: number;

  constructor(bytes: number, limit: number) {
    super(
      `Cited source exceeds the ${limit}-byte budget (observed at least ${bytes} bytes).`,
    );
    this.name = "OversizedSourceError";
    this.bytes = bytes;
    this.limit = limit;
  }
}

/**
 * Process-level, content-keyed memo for {@link indexSymbols} (COD-perf), in the
 * same discipline as the page parse cache in `wiki-pages.ts`: keyed by a hash
 * of the source bytes — never by path or time — so a changed file re-parses by
 * construction and nothing stale can ever be served. The sweep-scoped resolver
 * in `check.ts` already dedupes parses *within* one sweep; this cache is what
 * makes *repeat* sweeps (every sidebar refetch, drift-page load, reader
 * navigation) re-parse only files whose bytes actually changed, while still
 * reading every file fresh from disk — the snapshot read stays the
 * correctness boundary, only the pure parse is skipped.
 *
 * The cached Map is shared by reference: every consumer resolves through
 * {@link selectDeclaration}, which takes a ReadonlyMap — nothing mutates it.
 * Sized above the distinct-cited-file count of a large wiki (~330 here) so the
 * steady-state sweep never thrashes.
 */
export const MAX_SYMBOL_INDEX_ENTRIES = 512;
const indexCache = new Map<string, Promise<Map<string, ResolvedSymbol[]>>>();

/** Test/diagnostic hook. */
export function _clearSymbolIndexCache(): void {
  indexCache.clear();
}

/** Test-only cache-size probe for retention-boundary assertions. */
export function _symbolIndexCacheSizeForTests(): number {
  return indexCache.size;
}

/**
 * Every declaration in `source`, grouped by bare name in document order.
 *
 * One parse answers every Reference into a file: the drift sweep cites many
 * symbols per file (COD-perf: ~3.4x symbol References per distinct file), and a
 * per-Reference resolver would re-parse for each. {@link resolveSymbol} is this
 * plus {@link selectDeclaration}, so the two paths cannot drift apart.
 *
 * Every same-named declaration is kept, not just the first: which one a
 * Reference means is {@link selectDeclaration}'s decision, and it needs to see
 * that there was a choice at all.
 */
export async function indexSymbols(
  source: string,
  lang: LangId,
): Promise<Map<string, ResolvedSymbol[]>> {
  const bytes = Buffer.byteLength(source, "utf8");
  if (bytes > MAX_CITED_FILE_BYTES) {
    throw new OversizedSourceError(bytes, MAX_CITED_FILE_BYTES);
  }
  const key = `${lang}\0${createHash("sha1").update(source).digest("hex")}`;
  const hit = indexCache.get(key);
  if (hit) {
    // Refresh recency: re-insert so the hottest files survive eviction.
    indexCache.delete(key);
    indexCache.set(key, hit);
    return hit;
  }
  const idx = indexSymbolsUncached(source, lang);
  indexCache.set(key, idx);
  // A rejected parse (missing grammar WASM, runtime init failure) must not be
  // pinned as the permanent answer for these bytes — the next call retries.
  idx.catch(() => indexCache.delete(key));
  if (indexCache.size > MAX_SYMBOL_INDEX_ENTRIES) {
    const oldest = indexCache.keys().next().value;
    if (oldest !== undefined) indexCache.delete(oldest);
  }
  return idx;
}

async function indexSymbolsUncached(
  source: string,
  lang: LangId,
): Promise<Map<string, ResolvedSymbol[]>> {
  const indexed = await withTree(source, lang, (root) => {
    const out = new Map<string, ResolvedSymbol[]>();
    const visit = (node: Node, container: string | null, inBody: boolean) => {
      if (SKIP_SUBTREES.has(node.type)) return;
      const name = declarationName(node);
      if (name) {
        const target = hashTarget(node);
        const entry: ResolvedSymbol = {
          startLine: target.startPosition.row + 1,
          endLine: target.endPosition.row + 1,
          text: target.text,
          signature: signatureOf(node),
          container,
          ...(container && inBody ? { inBody: true as const } : {}),
        };
        const siblings = out.get(name);
        if (siblings) siblings.push(entry);
        else out.set(name, [entry]);
      }
      // A declaration's own name scopes everything below it, so a method knows
      // the class (or the const holding the object literal) it belongs to.
      const inner = name ?? container;
      // Below a function's body everything is internal to it; a named
      // declaration that is not a function (a class, an object) starts a
      // member scope again.
      const childInBody = FUNCTION_SCOPE_TYPES.has(node.type) ? true : name ? false : inBody;
      for (let i = 0; i < node.namedChildCount; i++) {
        const child = node.namedChild(i);
        if (child) visit(child, inner, childInBody);
      }
    };
    visit(root, null, false);
    return out;
  });
  return indexed ?? new Map();
}

/**
 * Pick the declaration a Reference names, or null when the file declares no
 * such name — which is what Broken means.
 *
 * First-in-document-order used to win outright, which was a silent lie
 * whenever one file declared the same bare name twice (a class method above an
 * exported function, two object literals' methods): drift compared the
 * captured hash against the *other* declaration and reported Fresh however
 * much the cited one changed. The rule is now explicit, most specific first:
 *
 *   - a dotted Reference ("Class.method") narrows to declarations enclosed by
 *     `Class` — the qualifier used to be thrown away;
 *   - a bare Reference prefers the file-scope declaration, so `handle` means the
 *     exported function, not the same-named method of a class above it (and a
 *     Java class isn't ambiguous with its own constructor);
 *   - anything still tied comes back flagged {@link ResolvedSymbol.ambiguous},
 *     so drift can report *unknown* instead of guessing.
 */
export function selectDeclaration(
  index: ReadonlyMap<string, readonly ResolvedSymbol[]>,
  symbol: string,
): ResolvedSymbol | null {
  const dot = symbol.lastIndexOf(".");
  const wanted = dot === -1 ? symbol : symbol.slice(dot + 1);
  const prefix = dot === -1 ? "" : symbol.slice(0, dot);
  const qualifier = prefix.slice(prefix.lastIndexOf(".") + 1);

  const all = index.get(wanted);
  if (!all || all.length === 0) return null;
  if (all.length === 1) return all[0];

  const scoped = qualifier ? all.filter((d) => d.container === qualifier) : [];
  if (scoped.length === 1) return scoped[0];
  const pool = scoped.length > 1 ? scoped : all;

  const fileScope = pool.filter((d) => d.container == null);
  if (fileScope.length === 1) return fileScope[0];

  const ambiguousContainers = [
    ...new Set(
      pool
        .map((declaration) => declaration.container)
        .filter((container): container is string => !!container),
    ),
  ];
  return {
    ...pool[0],
    ambiguous: true,
    ...(ambiguousContainers.length > 0 ? { ambiguousContainers } : {}),
  };
}

/**
 * Resolve a symbol name in `source` against the current tree: one parse, then
 * {@link selectDeclaration}'s disambiguation. Null when the symbol no longer
 * exists in this file.
 */
export async function resolveSymbol(
  source: string,
  lang: LangId,
  symbol: string,
): Promise<ResolvedSymbol | null> {
  return selectDeclaration(await indexSymbols(source, lang), symbol);
}

/** The canonical SymbolResolver — the real tree-sitter adapter. */
export const defaultSymbolResolver: SymbolResolver = resolveSymbol;
