"use client";

import { useEffect } from "react";
import { FileWarning, RotateCcw } from "lucide-react";
import { actionButtonVariants } from "@/components/ui/button";
import { Link } from "@/components/wiki/project-link";
import { PROJECT_HOME_URL } from "@/lib/wiki/page/page-url";

/**
 * The reader's render-time safety net. `page.tsx` already gates *compile*
 * failures into MalformedPageView, but a page that compiles can still throw
 * while React renders it — an MDX component handed an off-vocabulary prop is
 * the usual cause, and those props are agent-authored with no gate that
 * inspects them. Without a boundary here that throw unwinds to the root and
 * takes the sidebar, the header, and every way back with it.
 *
 * Scoped to the `[slug]` segment on purpose: the wiki layout above stays
 * mounted, so navigation survives and the failure is contained to one page.
 */
export default function WikiPageError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => {
    console.error("[reader] Page render failed:", error);
  }, [error]);

  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto max-w-3xl px-8 pb-24 pt-16">
        <div className="rounded-lg border border-fuchsia-300 bg-fuchsia-50/50 px-6 py-5 dark:border-fuchsia-900 dark:bg-fuchsia-950/20">
          <h1 className="flex items-center gap-2 text-lg font-semibold tracking-tight text-fuchsia-900 dark:text-fuchsia-100">
            <FileWarning className="size-5 shrink-0" />
            This page failed while rendering
          </h1>
          <p className="mt-2 text-sm text-fuchsia-900/90 dark:text-fuchsia-100/90">
            The page parsed but threw as it was drawn. The usual cause is a
            component given a value outside its vocabulary — a{" "}
            <code className="font-mono text-xs">&lt;Note&gt;</code> type or a{" "}
            <code className="font-mono text-xs">&lt;Screenshot&gt;</code>{" "}
            annotation list, say — which nothing validates before render. The
            file on disk is untouched; the rest of the wiki still works.
          </p>

          <p className="mt-3 font-mono text-xs text-fuchsia-900/80 dark:text-fuchsia-100/80">
            {error.message}
            {error.digest && ` (${error.digest})`}
          </p>

          <div className="mt-4 flex flex-wrap items-center gap-2">
            <button
              onClick={reset}
              className={actionButtonVariants()}
            >
              <RotateCcw className="size-3" />
              Try again
            </button>
            <Link
              href="/wiki/drift"
              className="rounded-md px-2.5 py-1.5 text-xs text-muted-foreground hover:bg-muted hover:text-foreground"
            >
              See all malformed pages
            </Link>
            <Link
              href={PROJECT_HOME_URL}
              className="rounded-md px-2.5 py-1.5 text-xs text-muted-foreground hover:bg-muted hover:text-foreground"
            >
              Back to the wiki
            </Link>
          </div>
        </div>
      </div>
    </div>
  );
}
