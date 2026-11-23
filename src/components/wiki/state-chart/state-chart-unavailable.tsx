import { Link } from "@/components/wiki/project-link";
import type { Feature } from "@/lib/wiki/feature-map/schema";
import { stateChartWikiUrl } from "@/lib/wiki/placement/reader-url";
import type { StateChartResolution } from "@/lib/wiki/reader/feature-view-model";
import { ChartWaysOut } from "./state-chart-view";

const LINK =
  "font-medium text-foreground underline decoration-border underline-offset-2 hover:decoration-foreground";
const ID = "break-all rounded bg-muted px-1 py-px font-mono text-[12px]";
const TITLE = "text-xl font-semibold tracking-tight";

/** Errors listed before the rest collapse into a count. */
const ERRORS_SHOWN = 6;

/**
 * What a State chart URL shows when its chart cannot be read out of its
 * owner Page. The three causes each have their own message, because what a
 * reader does next differs: look for the Page, repair the Page, or pick a
 * chart the Page does hold.
 */
export function StateChartUnavailable({
  resolution,
  chartId,
  ownerPageId,
  returnTo,
}: {
  resolution: Exclude<StateChartResolution, { status: "ok" }>;
  chartId: string;
  /** The owner Page id the URL named, when its segment held one. */
  ownerPageId: string | null;
  returnTo: Feature | null;
}) {
  const owner = resolution.status === "owner-missing" ? null : resolution.owner;
  return (
    <div
      role="region"
      aria-label="State chart"
      tabIndex={0}
      data-scroll-container
      className="min-h-0 flex-1 overflow-y-auto outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
    >
      <section
        aria-labelledby="state-chart-unavailable-title"
        data-state-chart-status={resolution.status}
        className="mx-auto max-w-2xl px-4 pb-24 pt-8 sm:px-8 sm:pt-10"
      >
        <ChartWaysOut owner={owner} returnTo={returnTo} />

        {resolution.status === "owner-missing" && (
          <>
            <h1 id="state-chart-unavailable-title" className={TITLE}>
              The Page that holds this State chart is not in this wiki
            </h1>
            <p className="mt-4 text-sm leading-relaxed">
              A State chart lives in the body of its owner Page.{" "}
              {ownerPageId ? (
                <>
                  No Page of this wiki has the id <code className={ID}>{ownerPageId}</code>, so the
                  chart <code className={ID}>{chartId}</code> has nowhere to be read from.
                </>
              ) : (
                <>
                  The link names no Page of this wiki, so the chart{" "}
                  <code className={ID}>{chartId}</code> has nowhere to be read from.
                </>
              )}{" "}
              The Page was deleted, or the link comes from another project.
            </p>
          </>
        )}

        {resolution.status === "owner-malformed" && (
          <>
            <h1 id="state-chart-unavailable-title" className={TITLE}>
              The owner Page cannot be read
            </h1>
            <p className="mt-4 text-sm leading-relaxed">
              The chart <code className={ID}>{chartId}</code> is read out of the Page “
              {resolution.owner.title}”, and that Page is not valid at the moment, so nothing of
              it is shown. Open{" "}
              <Link href={resolution.owner.url} className={LINK}>
                the Page
              </Link>{" "}
              to see what is wrong and repair it.
            </p>
            <ul className="mt-3 list-disc space-y-1 pl-5 text-sm">
              {resolution.errors.slice(0, ERRORS_SHOWN).map((error, index) => (
                <li key={index} className="break-words">
                  {error}
                </li>
              ))}
            </ul>
            {resolution.errors.length > ERRORS_SHOWN && (
              <p className="mt-2 text-sm text-muted-foreground">
                And {resolution.errors.length - ERRORS_SHOWN} more.
              </p>
            )}
          </>
        )}

        {resolution.status === "chart-missing" && (
          <>
            <h1 id="state-chart-unavailable-title" className={TITLE}>
              This Page holds no State chart of that id
            </h1>
            <p className="mt-4 text-sm leading-relaxed">
              The Page “{resolution.owner.title}” holds no State chart{" "}
              <code className={ID}>{chartId}</code>. The chart was renamed or removed after the
              link was made.
            </p>
            {resolution.held.length > 0 ? (
              <>
                <h2 className="mt-5 text-sm font-semibold">State charts this Page holds</h2>
                <ul className="mt-2 space-y-1 text-sm">
                  {resolution.held.map((held) => (
                    <li key={held}>
                      <Link
                        href={stateChartWikiUrl(resolution.owner, held, {
                          returnTo: returnTo?.featureId,
                        })}
                        className={`font-mono text-[13px] ${LINK}`}
                      >
                        {held}
                      </Link>
                    </li>
                  ))}
                </ul>
              </>
            ) : (
              <p className="mt-3 text-sm text-muted-foreground">The Page holds no State chart.</p>
            )}
          </>
        )}
      </section>
    </div>
  );
}
