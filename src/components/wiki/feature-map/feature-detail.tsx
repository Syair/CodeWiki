import { FileText, Waypoints } from "lucide-react";
import { LABEL_SHA_LENGTH } from "@/lib/wiki/placement/placement-summary";
import { pageWikiUrl, stateChartWikiUrl } from "@/lib/wiki/placement/reader-url";
import { referenceDisplayLabel, referenceUnitKey } from "@/lib/wiki/page/schema";
import type { MapEvidenceVerdict } from "@/lib/drift/map-verdict-model";
import type { MapEvidence } from "@/lib/wiki/feature-map/schema";
import type {
  FeatureChartView,
  FeaturePageView,
  FeatureView,
} from "@/lib/wiki/reader/feature-view-model";
import type { FailedBinding } from "@/lib/wiki/map-integrator/binding-store";
import { EvidenceSource } from "@/components/wiki/evidence-source";
import { Link } from "@/components/wiki/project-link";
import { ChartEnhancementPanel } from "./chart-enhancement-panel";
import { FailedBindings } from "./failed-bindings";
import { FeatureUpdatePanel } from "./feature-update-panel";
import { LinkedPageState } from "./linked-page-state";
import { BADGE, REPAIR_BADGE } from "./link-repair-marks";
import { EVIDENCE_MEANING, EvidencePill, useFeatureVerdict } from "./map-verdicts";
import { StructuralRepairPanel } from "./structural-repair-panel";
import { SuccessorBindingPanel } from "./successor-binding-panel";

const SUBHEADING = "mt-5 mb-1.5 text-xs font-semibold uppercase tracking-wider text-muted-foreground";
export const LINK =
  "font-medium text-foreground underline decoration-border underline-offset-2 hover:decoration-foreground";
const ID = "break-all rounded bg-muted px-1 py-px font-mono text-[12px]";

/** One Page link of a Feature: a link to the Page, or in words why there is none to follow. */
export function PageLinkRow({ link, returnTo }: { link: FeaturePageView; returnTo: FeatureView["feature"] }) {
  if (link.state === "linked") {
    return (
      <li className="flex items-start gap-2">
        <FileText className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" aria-hidden />
        <span className="flex flex-wrap items-baseline gap-x-2">
          <Link
            href={pageWikiUrl(link.page, { returnTo: returnTo.featureId })}
            className={LINK}
          >
            {link.page.title}
          </Link>
          <LinkedPageState slug={link.page.slug} />
        </span>
      </li>
    );
  }
  if (link.state === "missing" && link.successor) {
    const { successor } = link;
    // The successor is a link, the gone id is not: it leads nowhere any more.
    return (
      <li className="flex flex-wrap items-baseline gap-x-2 gap-y-1" data-link-repair="page">
        <span className={REPAIR_BADGE}>Needs repair</span>
        <span>
          Page <code className={ID}>{link.pageId}</code> was merged into{" "}
          <Link href={pageWikiUrl(successor, { returnTo: returnTo.featureId })} className={LINK}>
            {successor.title}
          </Link>
          .
        </span>
        <SuccessorBindingPanel
          featureId={returnTo.featureId}
          link={{ kind: "page", pageId: link.pageId }}
          what="Page link"
        />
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

/** One State chart link of a Feature: a link to the chart, or in words why there is none to follow. */
export function ChartLinkRow({ link, returnTo }: { link: FeatureChartView; returnTo: FeatureView["feature"] }) {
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
          <LinkedPageState slug={owner.slug} label="Owner Page" />
        </span>
      </li>
    );
  }
  if (link.state === "pending") {
    return (
      <li className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
        <span className={BADGE}>Pending</span>
        <span>
          <span className="text-muted-foreground">Waiting for a State chart: </span>
          {link.description}
        </span>
      </li>
    );
  }
  const { resolution, chartId, ownerPageId } = link;
  if (resolution.status === "owner-missing" && resolution.successor) {
    const { owner, holdsChart } = resolution.successor;
    const successor = (
      <Link href={pageWikiUrl(owner, { returnTo: returnTo.featureId })} className={LINK}>
        {owner.title}
      </Link>
    );
    return (
      <li className="flex flex-wrap items-baseline gap-x-2 gap-y-1" data-link-repair="chart">
        <span className={holdsChart ? REPAIR_BADGE : BADGE}>{holdsChart ? "Needs repair" : "Missing"}</span>
        <span>
          State chart <code className={ID}>{chartId}</code>: its owner Page <code className={ID}>{ownerPageId}</code> was
          merged into {successor}
          {holdsChart ? ", which holds this chart." : ", which holds no chart of that id, so there is nothing to bind it to."}
        </span>
        {holdsChart && (
          <SuccessorBindingPanel
            featureId={returnTo.featureId}
            link={{ kind: "chart", ownerPageId, chartId }}
            what="State chart link"
          />
        )}
      </li>
    );
  }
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

function EvidenceRow({ evidence, verdict }: { evidence: MapEvidence; verdict: MapEvidenceVerdict | null }) {
  const { capture } = evidence;
  return (
    <li className="flex flex-wrap items-baseline gap-x-2 gap-y-1" data-evidence-state={verdict?.status}>
      {/* How it reads against the checkout now; an uncaptured entry says so below. */}
      {verdict && verdict.status !== "uncaptured" && <EvidencePill state={verdict.status} />}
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
        <span className={`${BADGE} max-w-full whitespace-normal [overflow-wrap:anywhere]`}>
          Captured <time dateTime={capture.capturedAt}>{captureTime(capture.capturedAt)}</time> at commit{" "}
          {capture.snapshot.commit.slice(0, LABEL_SHA_LENGTH)}
          {capture.snapshot.clean ? "" : ", over uncommitted changes"}
        </span>
      )}
      {verdict && verdict.status !== "fresh" && verdict.status !== "uncaptured" && (
        <span className="basis-full text-[13px] text-muted-foreground">{verdict.reason}</span>
      )}
    </li>
  );
}

const APPLICABILITY_LABEL = {
  "not-applicable": "No State chart suits this Feature.",
  undetermined: "Nobody has judged yet whether a State chart suits this Feature.",
} as const;

/**
 * What a Feature's level of the map says below its links: who it is for, what
 * they get, where it stops, whether a State chart suits it, and the Map
 * evidence it is asserted on. Everything shown comes from the map.
 */
export function FeatureFacts({
  view,
  failedBindings = [],
  summarized = false,
}: {
  view: FeatureView;
  /** The bindings of this Feature that were refused and can be retried. */
  failedBindings?: readonly FailedBinding[];
  /** True where the outcome and the boundary are already said above, so they are not said twice. */
  summarized?: boolean;
}) {
  const { feature, domains, pages, charts } = view;
  const { stateCharts } = feature;
  // Where a chart the Feature waits for can be written: the Pages it links.
  const linkedPages = pages.flatMap((link) =>
    link.state === "linked" ? [{ id: link.page.id, title: link.page.title }] : [],
  );
  const waiting = charts.flatMap((link) => (link.state === "pending" ? [link] : []));
  const verdict = useFeatureVerdict(feature.featureId);

  return (
    <section aria-labelledby="feature-facts-title" className="mt-8">
      <h4 id="feature-facts-title" className="text-sm font-semibold">
        About this Feature
      </h4>

      <FailedBindings failed={failedBindings} />

      <dl className="mt-3 grid grid-cols-1 gap-x-4 gap-y-2 text-sm sm:grid-cols-[9rem_1fr]">
        <dt className="font-medium text-muted-foreground">Actor</dt>
        <dd>{feature.actor}</dd>
        {!summarized && (
          <>
            <dt className="font-medium text-muted-foreground">Expected outcome</dt>
            <dd>{feature.expectedOutcome}</dd>
            <dt className="font-medium text-muted-foreground">Boundary</dt>
            <dd>{feature.boundary}</dd>
          </>
        )}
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
        <dt className="font-medium text-muted-foreground">State chart</dt>
        <dd>
          {stateCharts.applicability === "applicable" ? (
            <>
              A State chart suits this Feature.{" "}
              <span className="text-muted-foreground">{stateCharts.reason}</span>
            </>
          ) : (
            <>
              {APPLICABILITY_LABEL[stateCharts.applicability]}{" "}
              <span className="text-muted-foreground">{stateCharts.reason}</span>
            </>
          )}
        </dd>
      </dl>

      {waiting.length > 0 && (
        <>
          <h5 className={SUBHEADING}>State charts to write</h5>
          <ul className="space-y-3 text-sm">
            {waiting.map((link, index) => (
              <li key={`${index}:${link.description}`}>
                <p>{link.description}</p>
                <ChartEnhancementPanel
                  featureId={feature.featureId}
                  description={link.description}
                  pages={linkedPages}
                />
              </li>
            ))}
          </ul>
        </>
      )}

      <h5 className={`${SUBHEADING} flex items-center gap-2`}>
        Map evidence
        {verdict && <EvidencePill state={verdict.state} />}
      </h5>
      {/* The Feature's own evidence only: its Pages and State charts are judged on theirs, above. */}
      {verdict && <p className="mb-2 text-[13px] text-muted-foreground">{EVIDENCE_MEANING[verdict.state]}</p>}
      {verdict?.state === "stale" && (
        <div className="mb-3">
          <FeatureUpdatePanel featureId={feature.featureId} />
        </div>
      )}
      {/* Any line range may have moved. File and symbol repairs depend on the current verdict. */}
      {verdict && (
        <div className="mb-3">
          <StructuralRepairPanel
            featureId={feature.featureId}
            name={feature.name}
            evidence={feature.evidence.map((entry, index) => ({
              unit: referenceUnitKey(entry.reference),
              label: referenceDisplayLabel(entry.reference),
              lineRange: entry.reference.kind === "lines",
              broken: verdict.evidence[index]?.status === "broken",
            }))}
          />
        </div>
      )}
      <ul className="space-y-1.5 text-sm">
        {feature.evidence.map((evidence, index) => (
          <EvidenceRow key={index} evidence={evidence} verdict={verdict?.evidence[index] ?? null} />
        ))}
      </ul>
    </section>
  );
}
