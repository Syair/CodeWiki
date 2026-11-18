"use client";

import { useState } from "react";
import { referenceOfUnitKey, type ReferenceAnchor } from "@/lib/wiki/page/schema";
import { CitationModal } from "./citation-modal";

/**
 * An evidence name that opens the source it names: a Feature's Map evidence,
 * or an evidence key of a State chart transition. It opens the **Source
 * window** a Page's Citation opens, so a reader checks a Feature or a
 * transition against the code the same way they check a sentence.
 *
 * It keeps its own open state and needs no provider, since these names are
 * shown outside a Page too: on the Feature map and on a chart's own view.
 */
export function EvidenceSource({
  reference,
  evidenceKey,
  label,
  className = "",
}: {
  /** The Reference to open. Give this or `evidenceKey`. */
  reference?: ReferenceAnchor;
  /** A citation unit (`path#symbol`, `path#L1-9` or `path`), as a State chart transition holds it. */
  evidenceKey?: string;
  /** What the button reads; defaults to the key. */
  label?: string;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const anchor = reference ?? referenceOfUnitKey(evidenceKey ?? "");
  const text = label ?? evidenceKey ?? anchor.path;

  return (
    <>
      <button
        type="button"
        aria-haspopup="dialog"
        aria-label={`Open the source of ${text}`}
        onClick={() => setOpen(true)}
        className={`text-left font-mono underline decoration-border underline-offset-2 [overflow-wrap:anywhere] hover:decoration-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${className}`}
      >
        {text}
      </button>
      {open && (
        <CitationModal
          target={{
            path: anchor.path,
            ...(anchor.kind === "symbol" ? { symbol: anchor.symbol } : {}),
            ...(anchor.kind === "lines" ? { lines: anchor.lines } : {}),
          }}
          // No Page is the one this is read from, so every Page that cites it is listed.
          fromSlug=""
          onClose={() => setOpen(false)}
        />
      )}
    </>
  );
}
