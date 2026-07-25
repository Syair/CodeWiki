"use client";

import { useEffect } from "react";
import "./globals.css";

/**
 * Last resort: the root layout itself failed, so Next has thrown away the
 * document that layout would have produced. This component supplies its own
 * `<html>`/`<body>` — nothing above it survives, which is also why it repeats
 * the no-flash theme boot script rather than inheriting it.
 *
 * Deliberately dependency-free beyond React: whatever broke the root layout may
 * well be what a fancier fallback would reach for.
 */
export default function GlobalError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => {
    console.error("[app] Root layout failed:", error);
  }, [error]);

  return (
    <html lang="en" suppressHydrationWarning className="h-full antialiased">
      <head>
        <script
          dangerouslySetInnerHTML={{
            __html: `(function(){try{var t=localStorage.getItem('theme');if(t==='dark'||((!t||t==='system')&&matchMedia('(prefers-color-scheme: dark)').matches))document.documentElement.classList.add('dark');}catch(e){}})();`,
          }}
        />
      </head>
      <body className="flex min-h-full flex-col items-center justify-center gap-4 px-6 py-24">
        <h1 className="text-xl font-semibold tracking-tight">
          CodeWiki couldn&rsquo;t start
        </h1>
        <p className="max-w-md text-center text-sm text-muted-foreground">
          The application shell failed to render, so no part of the wiki could
          be drawn. Your pages are untouched on disk. If retrying doesn&rsquo;t
          help, restart the CodeWiki process.
        </p>
        <p className="max-w-lg text-center font-mono text-xs text-muted-foreground/90">
          {error.message}
          {error.digest && ` (${error.digest})`}
        </p>
        <button
          onClick={reset}
          className="rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/90"
        >
          Try again
        </button>
      </body>
    </html>
  );
}
