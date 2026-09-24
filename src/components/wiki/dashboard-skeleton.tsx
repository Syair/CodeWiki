import { Activity, Gauge, LoaderCircle } from "lucide-react";

type DashboardKind = "coverage" | "drift";

const DASHBOARD_COPY = {
  coverage: {
    title: "Coverage",
    eyebrow: "wiki-wide coverage",
    loading: "Computing live source coverage…",
    Icon: Gauge,
  },
  drift: {
    title: "Drift",
    eyebrow: "wiki-wide freshness",
    loading: "Checking every page against the working tree…",
    Icon: Activity,
  },
} satisfies Record<
  DashboardKind,
  {
    title: string;
    eyebrow: string;
    loading: string;
    Icon: typeof Gauge;
  }
>;

function SkeletonLine({ className }: { className: string }) {
  return <div className={`rounded bg-muted ${className}`} />;
}

function CoverageSkeleton() {
  return (
    <>
      <div className="mt-6 grid grid-cols-3 gap-3">
        {Array.from({ length: 3 }, (_, index) => (
          <div key={index} className="rounded-lg border border-border p-4">
            <SkeletonLine className="h-4 w-20" />
            <SkeletonLine className="mt-3 h-7 w-12" />
            <SkeletonLine className="mt-2 h-3 w-24" />
          </div>
        ))}
      </div>

      <section className="mt-8">
        <SkeletonLine className="h-4 w-14" />
        <div className="mt-3 space-y-3">
          {Array.from({ length: 4 }, (_, index) => (
            <div key={index} className="flex items-center gap-3">
              <SkeletonLine className="h-4 w-48 shrink-0" />
              <SkeletonLine className="h-1.5 flex-1" />
              <SkeletonLine className="h-3 w-32 shrink-0" />
            </div>
          ))}
        </div>
      </section>

      <section className="mt-8">
        <SkeletonLine className="h-4 w-20" />
        <SkeletonLine className="mt-3 h-3 w-72" />
        <div className="mt-3 space-y-3">
          {Array.from({ length: 6 }, (_, index) => (
            <div key={index} className="flex items-center gap-3">
              <SkeletonLine className="h-3 w-8 shrink-0" />
              <SkeletonLine
                className={`h-3 ${index % 2 === 0 ? "w-2/3" : "w-1/2"}`}
              />
              <SkeletonLine className="ml-auto h-4 w-20 shrink-0 rounded-full" />
            </div>
          ))}
        </div>
      </section>
    </>
  );
}

function DriftSkeleton() {
  return (
    <>
      {/* The freshness summary strip's three rows, so the chips below do not
          jump when it arrives. */}
      <div className="mt-6 space-y-2 rounded-lg border border-border px-4 py-3">
        {["w-3/4", "w-2/3", "w-1/2"].map((width) => (
          <div key={width} className="flex items-center gap-4">
            <SkeletonLine className="h-3 w-16 shrink-0" />
            <SkeletonLine className={`h-3 ${width}`} />
          </div>
        ))}
      </div>

      <div className="mt-4 flex gap-2">
        {Array.from({ length: 4 }, (_, index) => (
          <SkeletonLine key={index} className="h-6 w-20 rounded-full" />
        ))}
      </div>

      <div className="mt-6 space-y-2">
        {Array.from({ length: 6 }, (_, index) => (
          <div
            key={index}
            className="flex items-center gap-3 rounded-lg border border-border px-4 py-3"
          >
            <SkeletonLine className="size-2 shrink-0 rounded-full" />
            <div className="min-w-0 flex-1">
              <SkeletonLine
                className={`h-4 ${index % 2 === 0 ? "w-48" : "w-36"}`}
              />
              <SkeletonLine className="mt-2 h-3 w-56 max-w-full" />
            </div>
            <SkeletonLine className="h-5 w-16 shrink-0 rounded-full" />
          </div>
        ))}
      </div>

      <section className="mt-8 rounded-lg border border-border p-4">
        <SkeletonLine className="h-4 w-28" />
        <SkeletonLine className="mt-3 h-3 w-80 max-w-full" />
      </section>
    </>
  );
}

/** Route fallback for live wiki-wide computations. */
export function DashboardSkeleton({ kind }: { kind: DashboardKind }) {
  const { title, eyebrow, loading, Icon } = DASHBOARD_COPY[kind];

  return (
    <div
      className="min-h-0 flex-1 overflow-y-auto"
      role="status"
      aria-live="polite"
      aria-busy="true"
    >
      <div className="mx-auto max-w-4xl px-8 pb-24 pt-10">
        <div className="mb-2 flex items-center gap-2">
          <Icon className="size-4 text-muted-foreground" aria-hidden="true" />
          <span className="font-mono text-xs text-muted-foreground">
            {eyebrow}
          </span>
        </div>
        <h1
          className={
            kind === "drift"
              ? "text-3xl font-semibold tracking-tight"
              : "text-2xl font-semibold"
          }
        >
          {title}
        </h1>
        <p className="mt-3 flex items-center gap-2 text-sm text-muted-foreground">
          <LoaderCircle
            className="size-4 animate-spin motion-reduce:animate-none"
            aria-hidden="true"
          />
          {loading}
        </p>

        <div
          className="animate-pulse motion-reduce:animate-none"
          aria-hidden="true"
        >
          {kind === "coverage" ? <CoverageSkeleton /> : <DriftSkeleton />}
        </div>
      </div>
    </div>
  );
}
