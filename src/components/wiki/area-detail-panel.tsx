import { Layers, ArrowRight } from "lucide-react";
import { planUrl } from "@/lib/wiki/page/page-url";
import { Link } from "@/components/wiki/project-link";

/**
 * Round-2 deepening affordance (COD-40/COD-71). Shown only on Area
 * overview pages. It does not generate immediately (COD-71): it enters
 * the shared Plan review workflow (`/wiki/plan?scope=area`), where the server
 * derives the Area's non-Documented files from live Coverage, proposes detail
 * pages, and the user reviews before any generation runs. Approved pages are
 * created as children of this overview with `outline` provenance.
 */
export function AreaDetailPanel({ slug }: { slug: string }) {
  return (
    <section className="mt-6 rounded-lg border border-border bg-muted/30 p-4">
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-start gap-2">
          <Layers className="mt-0.5 size-4 shrink-0 text-indigo-600 dark:text-indigo-300" />
          <div>
            <p className="text-sm font-medium">Detail pages for this area</p>
            <p className="text-xs text-muted-foreground">
              Plan the flows, modules, and reference pages under this subsystem —
              scoped to its undocumented files. You&apos;ll review the proposals
              before any pages are generated.
            </p>
          </div>
        </div>
        <Link
          href={planUrl({ kind: "area", slug })}
          className="inline-flex shrink-0 items-center gap-1.5 rounded-md bg-indigo-600 px-3 py-1.5 text-sm font-medium text-white transition-colors hover:bg-indigo-500"
        >
          Plan detail pages
          <ArrowRight className="size-3.5" />
        </Link>
      </div>
    </section>
  );
}
