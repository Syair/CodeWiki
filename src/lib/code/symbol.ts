/**
 * What a resolved symbol *is*, and how to talk about an ambiguous one — the
 * parts of symbol resolution that carry no dependency on tree-sitter itself.
 *
 * They live apart from {@link ./treesitter} because that module loads
 * the `web-tree-sitter` WASM runtime, which reaches for `fs/promises` and
 * `module` and therefore cannot be bundled for a browser. The drift dashboard
 * is a Client Component and needs the classifier, the classifier needs this
 * type and this string, and importing them from the loader dragged the whole
 * Node-only runtime into the client bundle — breaking `next build` outright.
 *
 * Keeping the pure half here is what lets a browser bundle carry the vocabulary
 * without the parser.
 */

export type ResolvedSymbol = {
  /** 1-based inclusive line range of the declaration in the current source. */
  startLine: number;
  endLine: number;
  /** Full source text of the declaration node. */
  text: string;
  /**
   * Declaration head — the text before the body for anything function-shaped
   * (including `const f = (…) => …`, whose body hangs off the initializer),
   * otherwise the first line. What `signature_hash` is computed over.
   */
  signature: string;
  /**
   * Name of the nearest enclosing declaration (class, namespace, the const a
   * method literal hangs off), or null at file scope. What lets a dotted
   * citation pick the declaration it actually names. Absent on hand-built fakes.
   */
  container?: string | null;
  /**
   * Set when an executable body lies between the declaration and its
   * container (`invoke` in the object a factory function returns): it is
   * internal to the container, not a member of it, so a change to it is a
   * change to the container's behavior.
   */
  inBody?: true;
  /**
   * Set when the citation's name matched several declarations and none could
   * be singled out; the declaration returned is only the first one. Drift
   * reports this as *unknown* rather than comparing a hash against a
   * declaration it guessed at. When available, these are the enclosing
   * containers that can turn the bare name into an unambiguous citation.
   */
  ambiguous?: boolean;
  ambiguousContainers?: string[];
};

/** The final name in a dotted symbol, or the original unqualified name. */
export function bareSymbolName(symbol: string): string {
  return symbol.includes(".") ? symbol.slice(symbol.lastIndexOf(".") + 1) : symbol;
}

/**
 * Actionable guidance shared by capture, strict authoring, refresh, and drift
 * when a bare symbol names more than one declaration.
 */
export function symbolAmbiguityGuidance(
  symbol: string,
  containers: readonly string[] = [],
): string {
  const bare = bareSymbolName(symbol);
  const examples = [...new Set(containers)].map((container) => `${container}.${bare}`);
  if (examples.length > 0) {
    return `qualify it as ${examples.join(" or ")}.`;
  }
  return `qualify it with its enclosing container (for example Container.${bare}).`;
}
