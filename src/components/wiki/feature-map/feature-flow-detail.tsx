import { ArrowRightLeft, FileText, Link2, Map as MapIcon, Waypoints } from "lucide-react";
import type { FailedBinding } from "@/lib/wiki/map-integrator/binding-store";
import { featureWikiUrl } from "@/lib/wiki/placement/reader-url";
import { featurePlanUrl } from "@/lib/wiki/page/page-url";
import type { FeatureId } from "@/lib/wiki/feature-map/id";
import type {
  FeatureView,
  ForeignFeatureView,
  HandOverView,
  ReachedFromView,
  RelatedFeatureView,
} from "@/lib/wiki/reader/feature-view-model";
import { workspaceMapUrl } from "@/lib/wiki/workspace/workspace-url";
import { Link, useProjectScope } from "@/components/wiki/project-link";
import { ChartLinkRow, FeatureFacts, LINK, PageLinkRow } from "./feature-detail";
import { DETAIL_ID, DETAIL_TITLE_ID } from "./feature-dom-id";
import { CloseLink } from "./layer-nav";
import { plural } from "./plural";
import { ReasonSentence } from "./relation-words";

const KICKER = "text-[11px] font-semibold uppercase tracking-wider text-muted-foreground";
const HEADING = `flex items-center gap-1.5 ${KICKER}`;

/** Where a related Feature lives, said only when it is not where the selected one does. */
function elsewhere(related: RelatedFeatureView, home: string | null): string | null {
  const domain = related.domains.at(-1) ?? null;
  if ((domain?.domainId ?? null) === home) return null;
  return domain ? `in ${domain.name}` : "in no Feature domain";
}

/** Why a hand-over to another project leads nowhere here, in words: a named gap, never a broken link. */
function foreignGap(target: ForeignFeatureView | null): string {
  switch (target?.state ?? null) {
    case "retired":
      return "retired from that project's Feature map";
    case "missing":
      return "not in that project's Feature map";
    case "unreadable":
      return "that project's Feature map cannot be read";
    case "ambiguous":
      return "several checkouts on this machine hold that project";
    case "unregistered":
    case null:
    default:
      return "that project is not registered on this machine";
  }
}

/** Where a link to another Feature of this map leads: its level, or its place in the view the reader is in. */
type FeatureHref = (feature: { featureId: FeatureId; name: string }) => string;

function HandOverItem({ entry, hrefOf }: { entry: HandOverView; hrefOf: FeatureHref }) {
  if (entry.kind === "local") {
    return (
      <li>
        <Link href={hrefOf(entry.feature)} data-hand-over className={LINK}>
          {entry.feature.name}
        </Link>
      </li>
    );
  }
  const { target } = entry;
  if (target?.state === "live") {
    return (
      <li>
        {/* Another project's reader: a plain link, never scoped to this one. */}
        <a href={target.url} data-hand-over className={LINK}>
          {target.name}
        </a>
        <span className="ml-1.5 text-xs text-muted-foreground">in {target.projectName}</span>
      </li>
    );
  }
  const named = target && "name" in target ? `“${target.name}”` : `Feature ${entry.featureId}`;
  const project = target && "projectName" in target ? target.projectName : `project ${entry.projectId}`;
  return (
    <li data-hand-over-gap className="text-muted-foreground">
      {entry.unverified && (
        <span className="mr-1.5 rounded border border-amber-600/50 px-1 text-[11px] font-medium text-amber-800 dark:border-amber-400/50 dark:text-amber-300">
          Unverified
        </span>
      )}
      {named} in {project}: {foreignGap(target)}.
      {target?.state === "retired" && target.successors.length > 0 && (
        <>
          {" "}
          Its place was taken by{" "}
          {target.successors.map((successor, index) => (
            <span key={successor.url}>
              {index > 0 && ", "}
              <a href={successor.url} className={LINK}>
                {successor.name}
              </a>
            </span>
          ))}
          .
        </>
      )}
    </li>
  );
}

function ReachedFromItem({ entry, hrefOf }: { entry: ReachedFromView; hrefOf: FeatureHref }) {
  return entry.kind === "local" ? (
    <li>
      <Link href={hrefOf(entry.feature)} data-reached-from className={LINK}>
        {entry.feature.name}
      </Link>
    </li>
  ) : (
    <li>
      <a href={entry.url} data-reached-from className={LINK}>
        {entry.name}
      </a>
      <span className="ml-1.5 text-xs text-muted-foreground">in {entry.projectName}</span>
    </li>
  );
}

/** The Features it shares something with but no hand-over, said in words: those relations have no direction to draw. */
function SharedWith({ view, home, hrefOf }: { view: FeatureView; home: string | null; hrefOf: FeatureHref }) {
  const shared = view.related.flatMap((other) => {
    const reasons = other.reasons.filter((reason) => reason.kind !== "hand-over");
    return reasons.length > 0 ? [{ ...other, reasons }] : [];
  });
  return (
    <section aria-labelledby="feature-related-title" className="mt-6">
      <h4 id="feature-related-title" className={HEADING}>
        <Link2 className="size-3.5" aria-hidden />
        Shares a State chart, a Page or a source file with
      </h4>
      {shared.length > 0 ? (
        <ul className="mt-2 space-y-2">
          {shared.map((other) => {
            const where = elsewhere(other, home);
            return (
              <li
                key={other.feature.featureId}
                data-relation-kind={other.reasons[0]!.kind}
                className="rounded-lg border border-border px-3 py-2 text-sm"
              >
                <Link href={hrefOf(other.feature)} data-related-feature className={LINK}>
                  {other.feature.name}
                </Link>
                {where && <span className="ml-1.5 text-xs text-muted-foreground">{where}</span>}
                <p className="mt-1 text-[13px] leading-relaxed text-muted-foreground">
                  <ReasonSentence reasons={other.reasons} />
                </p>
              </li>
            );
          })}
        </ul>
      ) : (
        <p className="mt-2 text-sm text-muted-foreground">
          No other Feature links the same State chart or Page, or cites the same source file.
        </p>
      )}
    </section>
  );
}

/** How many of its links lead somewhere now, and how many source files its Map evidence cites. */
function linkCounts(view: FeatureView): string {
  const pages = view.pages.filter((link) => link.state === "linked").length;
  const charts = view.charts.filter((link) => link.state === "linked").length;
  const files = new Set(view.feature.evidence.map(({ reference }) => reference.path)).size;
  return `${plural(pages, "Page")} · ${plural(charts, "State chart")} · ${plural(files, "source file")}`;
}

/**
 * Where the Feature is on the Feature map of each Workspace its project is a
 * member of: every member's Features on one map, read-only.
 */
function WorkspaceMaps({ view }: { view: FeatureView }) {
  const { projectId } = useProjectScope();
  // A project with no Project id is on no Workspace map: a hand-over cannot name its Features.
  if (!projectId || !view.workspaces?.length) return null;
  return (
    <ul className="mt-3 space-y-1 text-sm" data-workspace-maps>
      {view.workspaces.map((workspace) => (
        <li key={workspace.id}>
          <Link
            href={workspaceMapUrl(workspace.id, { member: projectId, feature: view.feature.featureId })}
            className={`inline-flex items-center gap-1.5 ${LINK}`}
          >
            <MapIcon className="size-3.5" aria-hidden />
            Show in the {workspace.name} Workspace map
          </Link>
        </li>
      ))}
    </ul>
  );
}

/**
 * The selected Feature, beside the flow of its Feature domain: what it is
 * for, where the user goes on to and comes from, its outcome and its
 * boundary, then what explains it. Its box carries its name only, so this is
 * where a Feature is read. Every link is resolved against the Pages as they
 * are on disk now, and what waits for a Page or a State chart is said in
 * words and is not a link.
 */
export function FeatureFlowDetail({
  view,
  failedBindings = [],
  up,
  hrefOf = featureWikiUrl,
}: {
  view: FeatureView;
  /** The bindings of this Feature that were refused and can be retried. */
  failedBindings?: readonly FailedBinding[];
  /** The URL that closes it: its Feature domain, open. */
  up: string;
  /** Where a link to another Feature of this map leads; its own level unless the view keeps the reader. */
  hrefOf?: FeatureHref;
}) {
  const { feature, pages, charts, handsOverTo, reachedFrom } = view;
  const applicable = feature.stateCharts.applicability === "applicable";
  const home = view.domains.at(-1)?.domainId ?? null;

  return (
    <article
      id={DETAIL_ID}
      data-selected-feature
      aria-labelledby={DETAIL_TITLE_ID}
      className="@container/detail min-w-0 rounded-xl border border-border bg-card px-4 pb-4 shadow-sm [overflow-wrap:anywhere] [view-transition-name:fm-detail] sm:px-5 md:border-t-2 md:border-t-primary md:[&_:is(a,button)]:scroll-mt-32"
    >
      <div className="grid grid-cols-[minmax(0,1fr)_auto] items-start gap-x-3 border-b border-border bg-card py-3 md:sticky md:top-0 md:z-10">
        <p className={`self-center ${KICKER}`}>Feature</p>
        {/* Focused when the Feature opens, so a keyboard reader starts here. */}
        <h3
          id={DETAIL_TITLE_ID}
          tabIndex={-1}
          className="col-span-full row-start-2 mt-0.5 text-lg font-semibold leading-snug tracking-tight outline-none @min-[19rem]/detail:col-span-1"
        >
          {feature.name}
        </h3>
        <div className="col-start-2 row-start-1 @min-[19rem]/detail:row-span-2">
          <CloseLink href={up} returnFocus={feature.featureId} />
        </div>
      </div>

      <p className="mt-3 text-[15px] leading-relaxed">{feature.userGoal}</p>

      <section aria-labelledby="feature-hand-overs-title" className="mt-5">
        <h4 id="feature-hand-overs-title" className={HEADING}>
          <ArrowRightLeft className="size-3.5" aria-hidden />
          Hand-overs
        </h4>
        <p className="mt-2 text-sm font-semibold">Goes on to</p>
        {handsOverTo.length > 0 ? (
          <ul className="mt-1 space-y-1 text-sm">
            {handsOverTo.map((entry, index) => (
              <HandOverItem key={index} entry={entry} hrefOf={hrefOf} />
            ))}
          </ul>
        ) : (
          <p className="mt-1 text-sm text-muted-foreground">No Feature: the user does not go on to another from here.</p>
        )}
        <p className="mt-3 text-sm font-semibold">Reached from</p>
        {reachedFrom.length > 0 ? (
          <ul className="mt-1 space-y-1 text-sm">
            {reachedFrom.map((entry, index) => (
              <ReachedFromItem key={index} entry={entry} hrefOf={hrefOf} />
            ))}
          </ul>
        ) : (
          <p className="mt-1 text-sm text-muted-foreground">No Feature hands over to this one.</p>
        )}
      </section>

      <WorkspaceMaps view={view} />

      <dl className="mt-5 space-y-2 text-sm">
        <div>
          <dt className={KICKER}>Outcome</dt>
          <dd className="mt-0.5">{feature.expectedOutcome}</dd>
        </div>
        <div>
          <dt className={KICKER}>Boundary</dt>
          <dd className="mt-0.5">{feature.boundary}</dd>
        </div>
        <div>
          <dt className={KICKER}>Links</dt>
          <dd className="mt-0.5 tabular-nums text-muted-foreground" data-link-counts>
            {linkCounts(view)}
          </dd>
        </div>
      </dl>

      <section aria-label="What explains it">
        <h4 className={`${HEADING} mb-1.5 mt-6`}>
          <FileText className="size-3.5" aria-hidden />
          Pages that explain it
        </h4>
        {pages.length > 0 ? (
          <ul className="space-y-1.5 text-sm">
            {pages.map((link, index) => (
              <PageLinkRow key={index} link={link} returnTo={feature} />
            ))}
          </ul>
        ) : (
          <p className="text-sm text-muted-foreground">No Page explains this Feature yet.</p>
        )}
        {(pages.length === 0 || pages.some(link => link.state === "pending")) && !failedBindings?.some(f => f.linkPage) && (
          <Link className={`${LINK} mt-2 inline-block text-sm`} href={featurePlanUrl(feature.featureId)}>
            Plan Pages or link an existing Page
          </Link>
        )}
        <h4 className={`${HEADING} mb-1.5 mt-5`}>
          <Waypoints className="size-3.5" aria-hidden />
          State chart{charts.length > 1 ? "s" : ""}
        </h4>
        {charts.length > 0 ? (
          <ul className="space-y-2 text-sm">
            {charts.map((link, index) => (
              <ChartLinkRow key={index} link={link} returnTo={feature} />
            ))}
          </ul>
        ) : (
          <p className="text-sm text-muted-foreground">
            {applicable ? "No State chart is linked yet." : "None. The reason is under “About this Feature”."}
          </p>
        )}
      </section>

      <SharedWith view={view} home={home} hrefOf={hrefOf} />

      <FeatureFacts view={view} failedBindings={failedBindings} summarized />
    </article>
  );
}
