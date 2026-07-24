/**
 * The /api/source HTTP contract — the Source window plus the two enrichments
 * the HTTP adapter composes on top (Shiki highlighting and the reverse-index
 * `citedBy` lookup). Types only, zero runtime imports: the route builds this
 * shape, the reader's CitationModal consumes it type-only, and neither side
 * can drift from the other.
 */

import type { SourceWindow } from "./window";

export type SourceWireResponse = SourceWindow & {
  /** Absolute, platform-aware deep link assembled after containment succeeds. */
  editorUri: string;
  /**
   * Per-line Shiki HTML, or null when the language isn't highlightable. Tokens
   * carry `--shiki-light`/`--shiki-dark` custom properties rather than a baked
   * `color`, so one cached payload reads correctly in either theme; the reader
   * picks the variable (see `CitationModal`).
   */
  linesHtml: string[] | null;
  /** Reverse index: other pages citing this file. */
  citedBy: { id: string; slug: string; title: string }[];
};
