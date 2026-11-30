import { ChevronRight, X } from "lucide-react";
import type { DomainKey } from "@/lib/wiki/feature-map/layers";
import { featureMapWikiUrl } from "@/lib/wiki/placement/reader-url";
import { Link } from "@/components/wiki/project-link";

const CRUMB_LINK =
  "rounded text-muted-foreground underline decoration-border underline-offset-2 hover:text-foreground hover:decoration-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

/**
 * A level above the one being read: its name, the Feature domain it opens
 * (null for the first level), and the card to focus once it has opened,
 * which is the one the reader went down through.
 */
export type Crumb = { name: string; domain: DomainKey | null; returnFocus?: string };

/**
 * The levels above the one being read, outermost first, then the one being
 * read. Each is a link to its level, so the way up is one click and the
 * address it leads to is the one a reader came down through.
 */
export function LayerBreadcrumb({ above, here }: { above: readonly Crumb[]; here: string }) {
  return (
    <nav aria-label="Levels of the Feature map" className="mb-4 text-sm">
      <ol className="flex flex-wrap items-center gap-x-1.5 gap-y-1">
        {above.map((crumb, index) => (
          <li key={index} className="flex items-center gap-1.5">
            <Link
              href={featureMapWikiUrl({ domain: crumb.domain })}
              scroll={false}
              data-return-focus={crumb.returnFocus}
              className={CRUMB_LINK}
            >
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

/**
 * The way up from an open Feature domain or a selected Feature, as a link,
 * so it is also an address. Escape does the same (relation-preview.tsx).
 */
export function CloseLink({ href, returnFocus }: { href: string; returnFocus: string }) {
  return (
    <Link
      href={href}
      scroll={false}
      data-return-focus={returnFocus}
      aria-keyshortcuts="Escape"
      className="inline-flex shrink-0 items-center gap-1.5 rounded-md border border-border bg-background px-2.5 py-1 text-xs font-medium text-muted-foreground hover:border-foreground/40 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      <X className="size-3.5" aria-hidden />
      Close
      <kbd aria-hidden className="rounded border border-border px-1 font-sans text-[10px] leading-4">
        Esc
      </kbd>
    </Link>
  );
}

const FORM = "rounded px-2.5 py-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

/** The forms the map is read in. */
export type MapForm = "map" | "overview" | "list";

/**
 * The forms of the map: the flow that opens one level at a time, every
 * hand-over path at once, or every Feature in one list. Each is a link, so
 * the form is part of the address like the open Feature domain is.
 */
export function MapFormSwitch({ form, domain = null }: { form: MapForm; domain?: DomainKey | null }) {
  const forms: { form: MapForm; name: string; href: string }[] = [
    { form: "map", name: "Map", href: featureMapWikiUrl({ domain }) },
    { form: "overview", name: "Overview", href: featureMapWikiUrl({ overview: true }) },
    { form: "list", name: "List", href: featureMapWikiUrl({ list: true }) },
  ];
  return (
    <nav aria-label="Form of the Feature map">
      <ul className="inline-flex rounded-md border border-border p-0.5 text-xs font-medium">
        {forms.map((entry) => {
          const here = entry.form === form;
          return (
            <li key={entry.form}>
              <Link
                href={entry.href}
                aria-current={here ? "true" : undefined}
                className={`block ${FORM} ${here ? "bg-muted text-foreground" : "text-muted-foreground hover:text-foreground"}`}
              >
                {entry.name}
              </Link>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}
