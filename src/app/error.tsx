"use client";

import { useEffect } from "react";
import { AlertTriangle, RotateCcw } from "lucide-react";
import { Link } from "@/components/wiki/project-link";

/**
 * Root-segment boundary: the routes that sit outside the `(app)` group — the
 * `/` landing resolve, chiefly, which reads the project registry and the wiki
 * directory before it redirects. An unreadable target would otherwise escape to
 * `global-error`, which throws away the whole document chrome.
 */
export default function RootError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => {
    console.error("[app] Root render failed:", error);
  }, [error]);

  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-4 py-24">
      <div className="flex size-14 items-center justify-center rounded-full bg-muted">
        <AlertTriangle className="size-6 text-amber-600 dark:text-amber-400" />
      </div>
      <h1 className="text-xl font-semibold tracking-tight">
        CodeWiki couldn&rsquo;t open this project
      </h1>
      <p className="max-w-sm text-center text-sm text-muted-foreground">
        The wiki directory for the selected project couldn&rsquo;t be read.
        Check that the project still exists on disk, then try again.
      </p>
      <p className="max-w-lg px-6 text-center font-mono text-xs text-muted-foreground/90">
        {error.message}
        {error.digest && ` (${error.digest})`}
      </p>
      <div className="flex items-center gap-2">
        <button
          onClick={reset}
          className="flex items-center gap-1.5 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/90"
        >
          <RotateCcw className="size-3.5" />
          Try again
        </button>
        <Link
          href="/wiki/plan"
          className="rounded-md px-3 py-2 text-sm text-muted-foreground hover:bg-muted hover:text-foreground"
        >
          Go to Plan pages
        </Link>
      </div>
    </div>
  );
}
