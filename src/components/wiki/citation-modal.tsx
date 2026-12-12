"use client";

import { useEffect, useId, useState } from "react";
import { createPortal } from "react-dom";
import { FileCode2, ExternalLink, X, Loader2 } from "lucide-react";
import type { CitationRef } from "@/components/mdx";
import { Button, buttonVariants } from "@/components/ui/button";
import type { SourceWireResponse } from "@/lib/source/wire";
import { readSourceWindow } from "@/lib/source/source-client";
import { pageUrl } from "@/lib/wiki/page/page-url";
import { BACKDROP_ENTER, useDialogPanel } from "./modal-shell";
import { useRouter } from "@/components/wiki/project-link";

type CitationModalProps = {
  target: CitationRef;
  fromSlug: string;
  onClose: () => void;
};

/**
 * The **Source window** reader adapter (CONTEXT.md): opens the bounded slice of
 * *current* source a **Reference** points at, served by `/api/source` over the
 * `openSourceWindow` seam. Shows the symbol-anchored window with a line gutter,
 * the "also cited by" reverse-index links, and an open-in-editor deep link.
 * The human counterpart to the Live endpoint's `get_source`.
 */
export function CitationModal({ target, fromSlug, onClose }: CitationModalProps) {
  const { panelRef, dialogProps } = useDialogPanel({ onClose });
  const titleId = useId();
  // The Feature detail and its sticky header form a stacking context.
  // The source also covers the app header and the floating Ask button.
  return createPortal(
    <>
      <div
        className={`fixed inset-0 z-40 bg-black/50 ${BACKDROP_ENTER}`}
        onClick={onClose}
      />
      <div className="pointer-events-none fixed inset-0 z-50 flex items-center justify-center p-6">
        <div
          ref={panelRef}
          {...dialogProps}
          aria-labelledby={titleId}
          className="pointer-events-auto flex max-h-[80vh] md:h-[80vh] w-full max-w-3xl flex-col overflow-hidden rounded-xl border border-border bg-popover shadow-2xl outline-none animate-in fade-in-0 duration-150"
        >
          <header className="flex shrink-0 items-center gap-3 border-b border-border bg-muted/30 px-5 py-3">
            <span className="flex size-8 shrink-0 items-center justify-center rounded-md bg-primary/10 text-primary">
              <FileCode2 className="size-4" />
            </span>
            <div id={titleId} className="min-w-0 flex-1">
              <p title={target.path} className="truncate font-mono text-xs text-muted-foreground">
                {target.path}
              </p>
              {target.symbol && (
                <p title={target.symbol} className="truncate font-mono text-sm font-medium text-primary">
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
          <SourceContent
            key={JSON.stringify([fromSlug, target.path, target.symbol, target.lines])}
            target={target}
            fromSlug={fromSlug}
            onClose={onClose}
          />
        </div>
      </div>
    </>,
    document.body,
  );
}

// Keep focus and the title bar in place while a new Reference replaces the
// source, its scroll position and its reverse links as a single unit.
function SourceContent({ target, fromSlug, onClose }: CitationModalProps) {
  const router = useRouter();
  const [state, setState] = useState<
    | { kind: "loading" }
    | { kind: "ok"; data: SourceWireResponse }
    | { kind: "error"; message: string }
  >({ kind: "loading" });

  useEffect(() => {
    let cancelled = false;
    void readSourceWindow({
      path: target.path,
      from: fromSlug,
      symbol: target.symbol,
      lines: target.lines,
    }).then((result) => {
      if (cancelled) return;
      if (!result.ok) {
        setState({ kind: "error", message: result.error });
        return;
      }
      setState({ kind: "ok", data: result.data });
    });
    return () => {
      cancelled = true;
    };
  }, [target.path, target.symbol, target.lines, fromSlug]);

  return (
    <>
      <div
        className="min-h-0 flex-1 overflow-auto focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
        tabIndex={state.kind === "ok" ? 0 : undefined}
        role="region"
        aria-label="Source code"
      >
        {state.kind === "loading" && (
          <div className="p-5 text-xs text-muted-foreground">
            <p role="status" className="flex items-center gap-2">
              <Loader2 className="size-3.5 animate-spin" aria-hidden />
              Loading source…
            </p>
            <div aria-hidden className="mt-5 hidden space-y-3 md:block">
              {[42, 67, 53, 80, 64, 34, 51, 72].map((width) => (
                <div key={width} className="flex gap-4">
                  <span className="h-2 w-10 rounded bg-muted/70" />
                  <span className="h-2 rounded bg-muted" style={{ width: `${width}%` }} />
                </div>
              ))}
            </div>
          </div>
        )}
        {state.kind === "error" && (
          <p role="alert" className="p-6 text-sm text-destructive [overflow-wrap:anywhere]">
            Could not read this file: {state.message}
          </p>
        )}
        {state.kind === "ok" && <SourceView data={state.data} />}
      </div>
      {state.kind === "ok" && (
        <footer className="max-h-[25vh] shrink-0 overflow-y-auto border-t border-border bg-muted/20 px-5 py-2 text-[11px] text-muted-foreground">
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
            <p className="mt-1.5 [overflow-wrap:anywhere]">
              Also cited by:{" "}
              {state.data.citedBy.map((p, i) => (
                <span key={p.slug}>
                  {i > 0 && ", "}
                  <button
                    className="max-w-full text-left underline underline-offset-2 hover:text-foreground"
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
    </>
  );
}

/**
 * Token colors arrive as `--shiki-light`/`--shiki-dark` custom properties on
 * each span (the route can't know the reader's theme), so the `color` itself is
 * chosen here. Without this the panel renders github-light ink on the dark
 * `bg-popover` — near-invisible for every dark-mode user.
 */
const SHIKI_THEME_CLASS =
  "[&_span]:text-[var(--shiki-light)] dark:[&_span]:text-[var(--shiki-dark)]";

function SourceView({ data }: { data: SourceWireResponse }) {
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
                isSymbol ? "font-medium text-primary" : "text-muted-foreground/50"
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
