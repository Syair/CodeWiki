import Link from "next/link";
import { Boxes, ArrowRight } from "lucide-react";
import type { PageSummary } from "@/lib/wiki/read";
import { pageUrl } from "@/lib/wiki/page-url";

/**
 * The mechanical child-Area index on a Category page (ADR-0032). A Category is a
 * reference-less grouping shelf, so instead of the Area coverage affordance it
 * lists the Areas filed under it — derived live from the forest (`parent`
 * pointers), never authored into the page body, so it can never rot. The short
 * intro prose above it is the authored part; this list is always the truth.
 */
export function CategoryIndex({
  currentId,
  pages,
}: {
  currentId: string | null;
  pages: PageSummary[];
}) {
  const children = currentId
    ? pages
        .filter((p) => p.parent === currentId)
        .sort((a, b) => a.title.localeCompare(b.title))
    : [];

  if (children.length === 0) return null;

  return (
    <section className="mt-6 rounded-lg border border-border bg-muted/30 p-4">
      <p className="flex items-center gap-1.5 pb-3 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
        <Boxes className="size-3" />
        In this section — {children.length} area{children.length === 1 ? "" : "s"}
      </p>
      <ul className="flex flex-col gap-1">
        {children.map((c) => (
          <li key={c.id ?? c.slug}>
            <Link
              href={pageUrl(c)}
              className="group flex items-center justify-between gap-3 rounded-md px-2 py-1.5 text-sm transition-colors hover:bg-primary/5"
            >
              <span className="font-medium">{c.title}</span>
              <ArrowRight className="size-3.5 shrink-0 text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100" />
            </Link>
          </li>
        ))}
      </ul>
    </section>
  );
}
