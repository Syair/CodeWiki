"use client";

import { useEffect } from "react";
import { AlertTriangle, RotateCcw } from "lucide-react";
import { actionButtonVariants } from "@/components/ui/button";
import { Link } from "@/components/wiki/project-link";
import { PROJECT_HOME_URL } from "@/lib/wiki/page/page-url";

/**
 * Segment boundary for every app route — the graph canvas, the coverage map,
 * the plan and drift views, and any wiki route whose own boundary didn't catch
 * first. It sits *inside* the `(app)` layout, so the header, the project
 * switcher, and the theme toggle stay on screen: a failure in one view must
 * never leave the user with no way to reach another.
 */
export default function AppError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => {
    console.error("[app] View render failed:", error);
  }, [error]);

  return (
    <div className="flex min-h-0 flex-1 items-center justify-center px-8 py-16">
      <div className="w-full max-w-lg rounded-lg border border-border bg-background px-6 py-5">
        <h1 className="flex items-center gap-2 text-lg font-semibold tracking-tight">
          <AlertTriangle className="size-5 shrink-0 text-amber-600 dark:text-amber-400" />
          This view couldn&rsquo;t be drawn
        </h1>
        <p className="mt-2 text-sm text-muted-foreground">
          Something in this view threw while rendering. Nothing was written —
          your wiki files are exactly as they were. Retrying re-runs just this
          view; the rest of CodeWiki is still reachable from the header.
        </p>

        <p className="mt-3 font-mono text-xs text-muted-foreground/90">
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
            href={PROJECT_HOME_URL}
            className="rounded-md px-2.5 py-1.5 text-xs text-muted-foreground hover:bg-muted hover:text-foreground"
          >
            Back to the wiki
          </Link>
        </div>
      </div>
    </div>
  );
}
