import { ArrowLeft, LayoutGrid, Waypoints } from "lucide-react";
import type { PageId } from "@/lib/wiki/page/id-format";
import type { FeatureLinkToPage } from "@/lib/wiki/feature-map/outline";
import type { Feature } from "@/lib/wiki/feature-map/schema";
import { featureWikiUrl, stateChartWikiUrl } from "@/lib/wiki/placement/reader-url";
import { Link } from "@/components/wiki/project-link";

const LINK =
  "font-medium text-foreground underline decoration-border underline-offset-2 hover:decoration-foreground";

/**
 * The Features a Page explains, and the way back to the one a reader came
 * from. Everything here is derived from the Feature map on the request: a
 * Page writes no list of its Features, so there is nothing on the Page to
 * fall out of date. Every Feature that links the Page is listed and none is
 * drawn as its parent.
 *
 * Renders nothing for a Page no Feature links and no reader arrived at from
 * one, so a Page outside the map looks as it always has. A reader who did
 * arrive from a Feature the map no longer holds is told so.
 */
export function RelatedFeatures({
  page,
  links,
  returnTo,
  returnGone = null,
}: {
  page: { id: PageId; title: string };
  /** Every Feature that links the Page or a State chart it owns, in the map's order. */
  links: readonly FeatureLinkToPage[];
  /** The Feature the URL says the reader came from, when the map holds it. */
  returnTo: Feature | null;
  /**
   * The Feature id the URL carries when the map holds no Feature of that id:
   * the reader came from a Feature that has since moved or been removed.
   */
  returnGone?: string | null;
}) {
  if (links.length === 0 && !returnTo && !returnGone) return null;
  return (
    <section
      aria-labelledby="related-features-title"
      data-related-features
      className="mt-5 rounded-lg border border-border bg-muted/30 px-4 py-3"
    >
      <h2
        id="related-features-title"
        className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground"
      >
        <LayoutGrid className="size-3.5" aria-hidden />
        Related Features
      </h2>
      {returnTo && (
        <p className="mt-2 text-sm">
          <Link href={featureWikiUrl(returnTo)} className={`inline-flex items-center gap-1.5 ${LINK}`}>
            <ArrowLeft className="size-3.5 shrink-0" aria-hidden />
            Back to {returnTo.name}
          </Link>
        </p>
      )}
      {returnGone && (
        // Said and not hidden: the link the reader followed named a Feature,
        // and nothing here guesses which Feature it is now.
        <p role="status" className="mt-2 text-sm text-muted-foreground">
          The Feature this link came from is not on the Feature map any more. It moved or was
          removed.
        </p>
      )}
      {links.length > 0 ? (
        <ul className="mt-2 space-y-1.5 text-sm">
          {links.map(({ feature, linksPage, chartIds }) => (
            <li key={feature.featureId}>
              <Link href={featureWikiUrl(feature)} className={LINK}>
                {feature.name}
              </Link>
              {feature.featureId === returnTo?.featureId && (
                <span className="ml-2 text-xs text-muted-foreground">You came from here.</span>
              )}
              <span className="block text-[13px] text-muted-foreground">{feature.userGoal}</span>
              {chartIds.map((chartId) => (
                <span key={chartId} className="mt-0.5 flex items-center gap-1.5 text-[13px]">
                  <Waypoints className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
                  <span>
                    {linksPage ? "Also links" : "Links"} the State chart{" "}
                    <Link
                      href={stateChartWikiUrl(page, chartId, { returnTo: feature.featureId })}
                      className={`font-mono text-[12px] ${LINK}`}
                    >
                      {chartId}
                    </Link>{" "}
                    on this Page.
                  </span>
                </span>
              ))}
            </li>
          ))}
        </ul>
      ) : (
        <p className="mt-2 text-sm text-muted-foreground">
          No Feature on the Feature map links this Page.
        </p>
      )}
    </section>
  );
}
