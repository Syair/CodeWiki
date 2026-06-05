"use client";

import { createContext, useContext } from "react";
import { FileCode2, Hash } from "lucide-react";

export type CitationRef = {
  path: string;
  symbol?: string;
  lines?: [number, number];
};

type CitationContextValue = {
  onOpen?: (ref: CitationRef) => void;
};

const CitationContext = createContext<CitationContextValue>({});

export const CitationProvider = CitationContext.Provider;

type Props = CitationRef;

export function Citation({ path, symbol, lines }: Props) {
  const { onOpen } = useContext(CitationContext);
  const fileName = path.split("/").pop() ?? path;
  return (
    <button
      type="button"
      onClick={onOpen ? () => onOpen({ path, symbol, lines }) : undefined}
      className="inline-flex max-w-full items-center gap-1 rounded-md border border-border/70 bg-muted/40 px-1.5 py-0.5 align-baseline font-mono text-[0.85em] text-foreground transition-colors hover:border-primary/40 hover:bg-primary/5"
      title={`${path}${symbol ? "#" + symbol : lines ? ":" + lines[0] + "-" + lines[1] : ""}`}
    >
      <FileCode2 className="size-3 shrink-0 text-muted-foreground" />
      <span className="truncate text-muted-foreground">
        {path.replace(fileName, "")}
      </span>
      <span className="truncate">{fileName}</span>
      {symbol && (
        <>
          <Hash className="-mx-0.5 size-2.5 shrink-0 text-primary/70" />
          <span className="truncate text-primary">{symbol}</span>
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
