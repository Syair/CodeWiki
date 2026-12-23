/**
 * Instant feedback on navigation into a Page (COD-perf).
 *
 * The route awaits its slowest dependency before returning any JSX — the MDX
 * compile on a cache miss, plus a drift check that parses every cited file
 * with tree-sitter and shells out to git. None of that is needed to show the
 * shape of an article, so without this a navigation sits on the previous page
 * until all of it resolves. The reading column's measurements match `ReaderShell`'s
 * so the real article does not jump when it replaces this.
 */

function SkeletonLine({ className }: { className: string }) {
  return <div className={`rounded bg-muted ${className}`} />;
}

export default function PageLoading() {
  return (
    <div className="flex min-w-0 flex-1" role="status" aria-label="Loading page">
      <div className="min-w-0 flex-1">
        <div className="mx-auto max-w-3xl animate-pulse px-4 pb-24 pt-8 sm:px-8 sm:pt-10">
          <SkeletonLine className="h-3 w-24" />
          <SkeletonLine className="mt-4 h-8 w-2/3" />
          <SkeletonLine className="mt-3 h-4 w-full max-w-md" />

          <div className="mt-10 space-y-8">
            {Array.from({ length: 3 }, (_, section) => (
              <section key={section} className="space-y-3">
                <SkeletonLine className="h-5 w-48" />
                <SkeletonLine className="h-3 w-full" />
                <SkeletonLine className="h-3 w-full" />
                <SkeletonLine className="h-3 w-4/5" />
              </section>
            ))}
          </div>
          <span className="sr-only">Loading page…</span>
        </div>
      </div>
      {/* Stands in for the reader's outline column, which shifts the article left. */}
      <div aria-hidden className="hidden w-56 shrink-0 lg:block" />
    </div>
  );
}
