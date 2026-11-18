import { FileText, Waypoints, X } from "lucide-react";
import { LABEL_SHA_LENGTH } from "@/lib/wiki/placement/placement-summary";
import { pageWikiUrl, stateChartWikiUrl } from "@/lib/wiki/placement/reader-url";
import { referenceDisplayLabel } from "@/lib/wiki/page/schema";
import type { MapEvidence } from "@/lib/wiki/feature-map/schema";
import type {
  FeatureChartView,
  FeaturePageView,
  FeatureView,
} from "@/lib/wiki/reader/feature-view";
import type { FailedBinding } from "@/lib/wiki/map-integrator/binding-store";
import { EvidenceSource } from "@/components/wiki/evidence-source";
import { Link } from "@/components/wiki/project-link";
import { ChartEnhancementPanel } from "./chart-enhancement-panel";
import { FailedBindings } from "./failed-bindings";

const SUBHEADING = "mt-5 mb-1.5 text-xs font-semibold uppercase tracking-wider text-muted-foreground";
const BADGE =
  "shrink-0 rounded border border-border px-1.5 py-px text-[11px] font-medium text-muted-foreground";
const LINK =
  "font-medium text-foreground underline decoration-border underline-offset-2 hover:decoration-foreground";
const ID = "break-all rounded bg-muted px-1 py-px font-mono text-[12px]";

function PageLinkRow({ link, returnTo }: { link: FeaturePageView; returnTo: FeatureView["feature"] }) {
  if (link.state === "linked") {
    return (
      <li className="flex items-start gap-2">
        <FileText className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" aria-hidden />
        <Link
          href={pageWikiUrl(link.page, { returnTo: returnTo.featureId })}
          className={LINK}
        >
          {link.page.title}
        </Link>
      </li>
    );
  }
  if (link.state === "missing") {
    // Text and never a link: the id leads nowhere in this wiki any more.
    return (
      <li className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
        <span className={BADGE}>Missing</span>
        <span>
          Page <code className={ID}>{link.pageId}</code> is not in this wiki any more.
        </span>
      </li>
    );
  }
  return (
    <li className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
      <span className={BADGE}>Pending</span>
      <span>
        <span className="text-muted-foreground">Waiting for a Page: </span>
        {link.description}
      </span>
    </li>
  );
}

function ChartLinkRow({
  link,
  returnTo,
  pages,
}: {
  link: FeatureChartView;
  returnTo: FeatureView["feature"];
  /** The Pages the Feature links: where a chart it waits for can be written. */
  pages: readonly { id: string; title: string }[];
}) {
  if (link.state === "linked") {
    const { model, owner } = link;
    return (
      <li className="flex items-start gap-2">
        <Waypoints className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" aria-hidden />
        <span>
          <Link
            href={stateChartWikiUrl(owner, model.id, { returnTo: returnTo.featureId })}
            className={LINK}
          >
            {model.task}
          </Link>
          <span className="block text-[13px] text-muted-foreground">
            {model.states.length} states, {model.transitions.length} transitions. Actor:{" "}
            {model.actor}. Held by the Page “{owner.title}”.
          </span>
        </span>
      </li>
    );
  }
  if (link.state === "pending") {
    return (
      <li>
        <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
          <span className={BADGE}>Pending</span>
          <span>
            <span className="text-muted-foreground">Waiting for a State chart: </span>
            {link.description}
          </span>
        </div>
        <ChartEnhancementPanel featureId={returnTo.featureId} description={link.description} pages={pages} />
      </li>
    );
  }
  const { resolution, chartId, ownerPageId } = link;
  return (
    <li className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
      <span className={BADGE}>Missing</span>
      <span>
        State chart <code className={ID}>{chartId}</code>:{" "}
        {resolution.status === "owner-missing" ? (
          <>
            its owner Page <code className={ID}>{ownerPageId}</code> is not in this wiki any more.
          </>
        ) : resolution.status === "owner-malformed" ? (
          <>
            its owner Page “{resolution.owner.title}” cannot be read, so the chart cannot be
            shown.
          </>
        ) : (
          <>the Page “{resolution.owner.title}” holds no chart of that id any more.</>
        )}
      </span>
    </li>
  );
}

/** A capture time as it reads everywhere: the minute, in UTC, so a server and a browser print the same. */
function captureTime(capturedAt: string): string {
  const instant = new Date(capturedAt);
  return Number.isNaN(instant.getTime())
    ? capturedAt
    : `${instant.toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

function EvidenceRow({ evidence }: { evidence: MapEvidence }) {
  const { capture } = evidence;
  return (
    <li className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
      {/* The name opens the source it names, as a Citation on a Page does. */}
      <EvidenceSource
        reference={evidence.reference}
        label={referenceDisplayLabel(evidence.reference)}
        className="text-[12px]"
      />
      {capture.state === "uncaptured" ? (
        // Said in words. An entry nobody captured has no freshness to show,
        // and silence here would read as "nothing wrong".
        <span className={BADGE} title="CodeWiki has not captured this evidence, so it cannot tell whether the code still matches.">
          Not captured
        </span>
      ) : (
        <span className={BADGE}>
          Captured <time dateTime={capture.capturedAt}>{captureTime(capture.capturedAt)}</time> at commit{" "}
          {capture.snapshot.commit.slice(0, LABEL_SHA_LENGTH)}
          {capture.snapshot.clean ? "" : ", over uncommitted changes"}
        </span>
      )}
    </li>
  );
}

const APPLICABILITY_LABEL = {
  "not-applicable": "No State chart suits this Feature.",
  undetermined: "Nobody has judged yet whether a State chart suits this Feature.",
} as const;

/**
 * One Feature, read in place on the Feature map: what the user wants, what
 * they get, where the Feature stops, and what backs it. Everything shown
 * comes from the map and from the Pages as they are on disk now.
 */
export function FeatureDetail({
  view,
  titleId,
  closeHref,
  failedBindings = [],
}: {
  view: FeatureView;
  titleId: string;
  closeHref: string;
  /** The bindings of this Feature that were refused and can be retried. */
  failedBindings?: readonly FailedBinding[];
}) {
  const { feature, domains, pages, charts } = view;
  const { stateCharts } = feature;
  const linkedPages = pages.flatMap((link) =>
    link.state === "linked" ? [{ id: link.page.id, title: link.page.title }] : [],
  );

  return (
    <article aria-labelledby={titleId} className="px-3 py-4 sm:px-5">
      <header className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
            Feature
          </p>
          {/* Focused when a URL selects the Feature, so a keyboard reader starts here. */}
          <h3
            id={titleId}
            tabIndex={-1}
            className="mt-0.5 text-lg font-semibold tracking-tight outline-none"
          >
            {feature.name}
          </h3>
        </div>
        <Link
          href={closeHref}
          scroll={false}
          aria-label={`Close ${feature.name}`}
          className="flex size-8 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
        >
          <X className="size-4" aria-hidden />
        </Link>
      </header>

      <dl className="mt-3 grid grid-cols-1 gap-x-4 gap-y-2 text-sm sm:grid-cols-[9rem_1fr]">
        <dt className="font-medium text-muted-foreground">User goal</dt>
        <dd>{feature.userGoal}</dd>
        <dt className="font-medium text-muted-foreground">Actor</dt>
        <dd>{feature.actor}</dd>
        <dt className="font-medium text-muted-foreground">Expected outcome</dt>
        <dd>{feature.expectedOutcome}</dd>
        <dt className="font-medium text-muted-foreground">Boundary</dt>
        <dd>{feature.boundary}</dd>
        <dt className="font-medium text-muted-foreground">Not part of it</dt>
        <dd>
          {feature.nonGoals.length > 0 ? (
            <ul className="list-disc space-y-0.5 pl-4">
              {feature.nonGoals.map((nonGoal, index) => (
                <li key={index}>{nonGoal}</li>
              ))}
            </ul>
          ) : (
            <span className="text-muted-foreground">None recorded.</span>
          )}
        </dd>
        <dt className="font-medium text-muted-foreground">Feature domain</dt>
        <dd>
          {domains.length > 0 ? (
            domains.map((domain) => domain.name).join(" › ")
          ) : (
            <span className="text-muted-foreground">Not in a Feature domain.</span>
          )}
        </dd>
      </dl>

      <FailedBindings failed={failedBindings} />

      <h4 className={SUBHEADING}>Pages</h4>
      {pages.length > 0 ? (
        <ul className="space-y-1.5 text-sm">
          {pages.map((link, index) => (
            <PageLinkRow key={index} link={link} returnTo={feature} />
          ))}
        </ul>
      ) : (
        <p className="text-sm text-muted-foreground">No Page explains this Feature yet.</p>
      )}

      <h4 className={SUBHEADING}>State charts</h4>
      {stateCharts.applicability === "applicable" ? (
        <>
          <p className="text-sm text-muted-foreground">{stateCharts.reason}</p>
          {charts.length > 0 ? (
            <ul className="mt-2 space-y-2 text-sm">
              {charts.map((link, index) => (
                <ChartLinkRow key={index} link={link} returnTo={feature} pages={linkedPages} />
              ))}
            </ul>
          ) : (
            <p className="mt-1 text-sm text-muted-foreground">No State chart is linked yet.</p>
          )}
        </>
      ) : (
        <p className="text-sm">
          {APPLICABILITY_LABEL[stateCharts.applicability]}{" "}
          <span className="text-muted-foreground">{stateCharts.reason}</span>
        </p>
      )}

      <h4 className={SUBHEADING}>Map evidence</h4>
      <ul className="space-y-1.5 text-sm">
        {feature.evidence.map((evidence, index) => (
          <EvidenceRow key={index} evidence={evidence} />
        ))}
      </ul>
    </article>
  );
}
