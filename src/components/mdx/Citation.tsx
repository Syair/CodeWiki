"use client";

import { createContext, useContext } from "react";
import { FileCode2, Hash } from "lucide-react";
import type { AuthoredProps } from "@/lib/wiki/page/component-vocabulary";

export type CitationRef = AuthoredProps<"Citation">;

type CitationContextValue = {
  onOpen?: (ref: CitationRef) => void;
};

const CitationContext = createContext<CitationContextValue>({});

export const CitationProvider = CitationContext.Provider;

export function Citation({ path, symbol, lines }: CitationRef) {
  const { onOpen } = useContext(CitationContext);
  const fileName = path.split("/").pop() ?? path;
  return (
    <button
      type="button"
      onClick={onOpen ? () => onOpen({ path, symbol, lines }) : undefined}
      className="inline border-b border-primary/30 px-px text-left align-baseline font-mono text-[0.85em] text-foreground transition-colors hover:border-primary hover:bg-primary/5"
      title={`${path}${symbol ? "#" + symbol : lines ? ":" + lines[0] + "-" + lines[1] : ""}`}
    >
      {/* `inline` rather than `inline-flex` so a citation-dense sentence can
          break across lines at the chip instead of stranding it on the next
          one; the underline carries the affordance the dropped border used to.
          The directory lives in `title` only — repeating `src/lib/wiki/` in
          the running text tripled each chip's weight against the prose. */}
      <FileCode2 className="mr-0.5 inline size-3 -translate-y-px text-muted-foreground" />
      {fileName}
      {symbol && (
        <>
          <Hash className="inline size-2.5 -translate-y-px text-primary/70" />
          <span className="text-primary">{symbol}</span>
        </>
      )}
      {lines && (
        <span className="text-muted-foreground">
          :{lines[0]}-{lines[1]}
        </span>
      )}
    </button>
  );
}
