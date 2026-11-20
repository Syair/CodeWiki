import { ChevronRight } from "lucide-react";
import type { DomainKey } from "@/lib/wiki/feature-map/layers";
import { featureMapWikiUrl } from "@/lib/wiki/placement/reader-url";
import { Link } from "@/components/wiki/project-link";

const CRUMB_LINK =
  "rounded text-muted-foreground underline decoration-border underline-offset-2 hover:text-foreground hover:decoration-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

/** A layer above the one being read: its name and the Feature domain it opens, null for the app. */
export type Crumb = { name: string; domain: DomainKey | null };

/**
 * The layers above the one being read, outermost first, then the one being
 * read. Each is a link to its layer, so the way up is one click and the
 * address it leads to is the one a reader came down through.
 */
export function LayerBreadcrumb({ above, here }: { above: readonly Crumb[]; here: string }) {
  return (
    <nav aria-label="Layers of the Feature map" className="mb-3 text-sm">
      <ol className="flex flex-wrap items-center gap-x-1.5 gap-y-1">
        {above.map((crumb, index) => (
          <li key={index} className="flex items-center gap-1.5">
            <Link href={featureMapWikiUrl({ domain: crumb.domain })} className={CRUMB_LINK}>
              {crumb.name}
            </Link>
            <ChevronRight className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
          </li>
        ))}
        <li aria-current="page" className="font-medium">
          {here}
        </li>
      </ol>
    </nav>
  );
}

const FORM = "rounded px-2.5 py-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

/**
 * The two forms of the map: drawn in layers, or every Feature in one list.
 * Both are links, so the form is part of the address like the layer is.
 */
export function MapFormSwitch({ list, domain = null }: { list: boolean; domain?: DomainKey | null }) {
  return (
    <nav aria-label="Form of the Feature map">
      <ul className="inline-flex rounded-md border border-border p-0.5 text-xs font-medium">
        <li>
          <Link
            href={featureMapWikiUrl({ domain })}
            aria-current={list ? undefined : "true"}
            className={`block ${FORM} ${list ? "text-muted-foreground hover:text-foreground" : "bg-muted text-foreground"}`}
          >
            Map
          </Link>
        </li>
        <li>
          <Link
            href={featureMapWikiUrl({ list: true })}
            aria-current={list ? "true" : undefined}
            className={`block ${FORM} ${list ? "bg-muted text-foreground" : "text-muted-foreground hover:text-foreground"}`}
          >
            List
          </Link>
        </li>
      </ul>
    </nav>
  );
}
