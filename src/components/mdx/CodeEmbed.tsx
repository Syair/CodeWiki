"use client";

import { Children, type ReactNode } from "react";
import { FileCode2 } from "lucide-react";

type Props = {
  path: string;
  symbol?: string;
  language?: string;
  /** Inline source as a prop. Mutually exclusive with `children`. */
  code?: string;
  /** Inline source passed as JSX children (preferred in MDX). */
  children?: ReactNode;
  highlight?: number[];
};

function childrenToString(children: ReactNode): string {
  return Children.toArray(children)
    .map((c) => {
      if (typeof c === "string") return c;
      if (typeof c === "number") return String(c);
      return "";
    })
    .join("");
}

/**
 * In production this would resolve the symbol from live source at view time
 * via tree-sitter. For now the source is passed inline either through the
 * `code` prop or as JSX children (preferred in MDX, since MDX makes children
 * easy and props with multi-line strings awkward).
 */
export function CodeEmbed({
  path,
  symbol,
  language = "typescript",
  code,
  children,
  highlight = [],
}: Props) {
  const source = code ?? childrenToString(children);
  const lines = source.split("\n");
  return (
    <div className="my-5 overflow-hidden rounded-lg border border-border bg-muted/30">
      <div className="flex items-center gap-2 border-b border-border bg-muted/60 px-3 py-1.5">
        <FileCode2 className="size-3.5 text-muted-foreground" />
        <span className="font-mono text-xs text-muted-foreground">{path}</span>
        {symbol && (
          <>
            <span className="text-muted-foreground/40">·</span>
            <span className="font-mono text-xs text-primary">{symbol}</span>
          </>
        )}
        <span className="ml-auto rounded bg-background px-1.5 py-0.5 font-mono text-[10px] uppercase text-muted-foreground">
          {language}
        </span>
      </div>
      <pre className="overflow-x-auto px-4 py-3 text-xs leading-relaxed">
        {lines.map((line, i) => {
          const isHighlight = highlight.includes(i + 1);
          return (
            <div
              key={i}
              className={isHighlight ? "-mx-4 bg-primary/10 px-4" : ""}
            >
              <span className="mr-3 inline-block w-6 text-right text-muted-foreground/60 select-none">
                {i + 1}
              </span>
              <code className="font-mono">{line || " "}</code>
            </div>
          );
        })}
      </pre>
    </div>
  );
}
