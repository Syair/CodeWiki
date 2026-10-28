"use client";

import { useEffect, useId, useState } from "react";
import { useRouter } from "next/navigation";
import { FileCode2, ExternalLink, X, Loader2 } from "lucide-react";
import type { CitationRef } from "@/components/mdx";
import { Button, buttonVariants } from "@/components/ui/button";
import type { SourceWireResponse } from "@/lib/source/wire";
import { readActionResponse } from "@/lib/http/action-result";
import { pageUrl } from "@/lib/wiki/page-url";
import { useDialogPanel } from "./modal-shell";

/**
 * The **Source window** reader adapter (CONTEXT.md): opens the bounded slice of
 * *current* source a **Reference** points at, served by `/api/source` over the
 * `openSourceWindow` seam. Shows the symbol-anchored window with a line gutter,
 * the "also cited by" reverse-index links, and an open-in-editor deep link.
 * The human counterpart to the Live endpoint's `get_source`.
 */
export function CitationModal({
  target,
  fromSlug,
  onClose,
}: {
  target: CitationRef;
  fromSlug: string;
  onClose: () => void;
}) {
  const router = useRouter();
  const { panelRef, dialogProps } = useDialogPanel({ onClose });
  const titleId = useId();
  const [state, setState] = useState<
    | { kind: "loading" }
    | { kind: "ok"; data: SourceWireResponse }
    | { kind: "error"; message: string }
  >({ kind: "loading" });

  useEffect(() => {
    const params = new URLSearchParams({ path: target.path, from: fromSlug });
    if (target.symbol) params.set("symbol", target.symbol);
    if (target.lines) params.set("lines", `${target.lines[0]}-${target.lines[1]}`);
    let cancelled = false;
    // Reset to loading on target change. setState inside an effect is the
    // React 19 lint rule's "don't do this" flag, but the alternative (re-
    // keying the component on target change) is a heavier ask of the parent
    // for the same outcome here.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setState({ kind: "loading" });
    fetch(`/api/source?${params.toString()}`)
      .then((r) => readActionResponse<SourceWireResponse>(r))
      .then((result) => {
        if (cancelled) return;
        if (!result.ok) {
          setState({ kind: "error", message: result.error });
          return;
        }
        setState({ kind: "ok", data: result.data });
      })
      .catch((err) => {
        if (!cancelled) setState({ kind: "error", message: String(err) });
      });
    return () => {
      cancelled = true;
    };
  }, [target.path, target.symbol, target.lines, fromSlug]);

  return (
    <>
      <div
        className="fixed inset-0 z-40 bg-black/50"
        onClick={onClose}
      />
      <div className="fixed inset-0 z-50 flex items-center justify-center p-6">
        <div
          ref={panelRef}
          {...dialogProps}
          aria-labelledby={titleId}
          className="flex max-h-[80vh] w-full max-w-3xl flex-col overflow-hidden rounded-xl border border-border bg-popover shadow-2xl outline-none"
        >
          <header className="flex items-center gap-3 border-b border-border bg-muted/30 px-5 py-3">
            <span className="flex size-8 shrink-0 items-center justify-center rounded-md bg-primary/10 text-primary">
              <FileCode2 className="size-4" />
            </span>
            <div id={titleId} className="min-w-0 flex-1">
              <p className="truncate font-mono text-xs text-muted-foreground">
                {target.path}
              </p>
              {target.symbol && (
                <p className="truncate font-mono text-sm font-medium text-primary">
                  {target.symbol}
                </p>
              )}
              {target.lines && (
                <p className="truncate font-mono text-xs text-primary">
                  lines {target.lines[0]}–{target.lines[1]}
                </p>
              )}
            </div>
            <Button
              variant="ghost"
              size="icon-sm"
              onClick={onClose}
              aria-label="Close"
            >
              <X className="size-4" />
            </Button>
          </header>
          <div className="flex-1 overflow-y-auto">
            {state.kind === "loading" && (
              <div className="flex h-32 items-center justify-center text-xs text-muted-foreground">
                <Loader2 className="mr-2 size-3.5 animate-spin" />
                Loading source…
              </div>
            )}
            {state.kind === "error" && (
              <div className="p-6 text-sm text-destructive">
                Could not read this file: {state.message}
              </div>
            )}
            {state.kind === "ok" && <SourceView data={state.data} />}
          </div>
          {state.kind === "ok" && (
            <footer className="border-t border-border bg-muted/20 px-5 py-2 text-[11px] text-muted-foreground">
              <div className="flex items-center justify-between gap-3">
                <span className="font-mono">
                  lines {state.data.startLine}–{state.data.endLine} of{" "}
                  {state.data.totalLines}
                  {state.data.truncated && " (truncated)"}
                </span>
                <a
                  className={buttonVariants({ variant: "outline", size: "sm" })}
                  href={state.data.editorUri}
                >
                  <ExternalLink className="size-3" />
                  Open in editor
                </a>
              </div>
              {state.data.citedBy.length > 0 && (
                <p className="mt-1.5 truncate">
                  Also cited by:{" "}
                  {state.data.citedBy.map((p, i) => (
                    <span key={p.slug}>
                      {i > 0 && ", "}
                      <button
                        className="underline underline-offset-2 hover:text-foreground"
                        onClick={() => {
                          onClose();
                          router.push(pageUrl(p));
                        }}
                      >
                        {p.title}
                      </button>
                    </span>
                  ))}
                </p>
              )}
            </footer>
          )}
        </div>
      </div>
    </>
  );
}

/**
 * Token colors arrive as `--shiki-light`/`--shiki-dark` custom properties on
 * each span (the route can't know the reader's theme), so the `color` itself is
 * chosen here. Without this the panel rendered github-light ink on the dark
 * `bg-popover` — near-invisible for every dark-mode user.
 */
const SHIKI_THEME_CLASS =
  "[&_span]:text-[var(--shiki-light)] dark:[&_span]:text-[var(--shiki-dark)]";

/** The highlighted lines of one Source window; also the Review workbench's source view. */
export function SourceView({ data }: { data: Pick<SourceWireResponse, "body" | "startLine" | "symbolLine" | "linesHtml"> }) {
  const lines = data.body.split("\n");
  // Shiki output is per-line HTML built server-side from token colors only
  // (see /api/source) — safe to inject, falls back to plain text.
  const html = data.linesHtml && data.linesHtml.length === lines.length
    ? data.linesHtml
    : null;
  return (
    <pre className="p-5 text-xs leading-relaxed">
      {lines.map((line, i) => {
        const lineNo = data.startLine + i;
        // Mark the line the cited symbol resolves to, so the eye lands on the
        // relevant code instead of the top of the window. Full-bleed via -mx-5
        // to escape the <pre> padding, then realign with matching pl/pr.
        const isSymbol = data.symbolLine != null && lineNo === data.symbolLine;
        return (
          <div
            key={i}
            className={`flex ${
              isSymbol
                ? "-mx-5 border-l-2 border-primary bg-primary/[0.07] pr-5 pl-[18px]"
                : ""
            }`}
          >
            <span
              className={`mr-4 inline-block w-10 shrink-0 text-right select-none ${
                isSymbol ? "font-medium text-primary" : "text-muted-foreground"
              }`}
            >
              {lineNo}
            </span>
            {html ? (
              <code
                className={`flex-1 font-mono whitespace-pre ${SHIKI_THEME_CLASS}`}
                dangerouslySetInnerHTML={{ __html: html[i] || " " }}
              />
            ) : (
              <code className="flex-1 font-mono whitespace-pre">{line || " "}</code>
            )}
          </div>
        );
      })}
    </pre>
  );
}
