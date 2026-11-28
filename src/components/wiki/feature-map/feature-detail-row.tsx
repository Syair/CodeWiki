import { ArrowRightLeft, FileText, Link2, Waypoints } from "lucide-react";
import { RELATION_KINDS } from "@/lib/wiki/feature-map/relations";
import type { FailedBinding } from "@/lib/wiki/map-integrator/binding-store";
import { featureWikiUrl } from "@/lib/wiki/placement/reader-url";
import type {
  FeatureView,
  ForeignFeatureView,
  HandOverView,
  ReachedFromView,
  RelatedFeatureView,
} from "@/lib/wiki/reader/feature-view-model";
import { Link } from "@/components/wiki/project-link";
import { ChartLinkRow, FeatureFacts, LINK, PageLinkRow } from "./feature-detail";
import { DETAIL_TITLE_ID } from "./feature-dom-id";
import { CloseLink } from "./layer-nav";
import { KIND_NOTE, KIND_TAG, KindSample } from "./map-drawing";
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

function HandOverItem({ entry }: { entry: HandOverView }) {
  if (entry.kind === "local") {
    return (
      <li>
        <Link href={featureWikiUrl(entry.feature)} data-hand-over className={LINK}>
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

function ReachedFromItem({ entry }: { entry: ReachedFromView }) {
  return entry.kind === "local" ? (
    <li>
      <Link href={featureWikiUrl(entry.feature)} data-reached-from className={LINK}>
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

/**
 * Where the user goes from this Feature and where they come from: its
 * hand-overs, in this project or another member of its Workspace, and the
 * Features that hand over to it, derived and stored nowhere.
 */
function HandOvers({ view }: { view: FeatureView }) {
  const { handsOverTo, reachedFrom } = view;
  return (
    <section aria-labelledby="feature-hand-overs-title" className="mt-6">
      <h4 id="feature-hand-overs-title" className={HEADING}>
        <ArrowRightLeft className="size-3.5" aria-hidden />
        Hand-overs
      </h4>
      <p className="mt-3 text-sm font-semibold">Hands over to</p>
      {handsOverTo.length > 0 ? (
        <ul className="mt-1 space-y-1 text-sm">
          {handsOverTo.map((entry, index) => (
            <HandOverItem key={index} entry={entry} />
          ))}
        </ul>
      ) : (
        <p className="mt-1 text-sm text-muted-foreground">No Feature: the user does not go on to another from here.</p>
      )}
      <p className="mt-3 text-sm font-semibold">Reached from</p>
      {reachedFrom.length > 0 ? (
        <ul className="mt-1 space-y-1 text-sm">
          {reachedFrom.map((entry, index) => (
            <ReachedFromItem key={index} entry={entry} />
          ))}
        </ul>
      ) : (
        <p className="mt-1 text-sm text-muted-foreground">No Feature hands over to this one.</p>
      )}
    </section>
  );
}

/**
 * The selected Feature, opened under its card across the whole width of
 * its Feature domain: what explains it on one side, its Pages and its State
 * charts with everything the map says of it; the Features that relate to
 * it on the other, grouped under the strongest kind of each pair and each
 * with one sentence that names every reason. Every link is resolved against
 * the Pages as they are on disk now, and what waits for a Page or a State
 * chart is said in words and is not a link.
 */
export function FeatureDetailRow({
  view,
  failedBindings = [],
  up,
}: {
  view: FeatureView;
  /** The bindings of this Feature that were refused and can be retried. */
  failedBindings?: readonly FailedBinding[];
  /** The URL that closes it: its Feature domain, open. */
  up: string;
}) {
  const { feature, pages, charts, related } = view;
  const applicable = feature.stateCharts.applicability === "applicable";
  const home = view.domains.at(-1)?.domainId ?? null;

  return (
    <article
      data-selected-feature
      aria-labelledby={DETAIL_TITLE_ID}
      className="rounded-xl border border-foreground/70 bg-card px-4 py-4 shadow-sm sm:px-5 sm:py-5"
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className={KICKER}>Feature</p>
          {/* Focused when the Feature opens, so a keyboard reader starts here. */}
          <h3
            id={DETAIL_TITLE_ID}
            tabIndex={-1}
            className="mt-0.5 text-lg font-semibold leading-snug tracking-tight outline-none sm:text-xl"
          >
            {feature.name}
          </h3>
        </div>
        <CloseLink href={up} returnFocus={feature.featureId} />
      </div>

      <div className="mt-3 grid items-start gap-x-8 gap-y-6 @3xl:grid-cols-2">
        <div className="min-w-0">
          <p className="text-[15px] leading-relaxed">{feature.userGoal}</p>

          <section aria-label="What explains it">
            <h4 className={`${HEADING} mb-1.5 mt-5`}>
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

          <FeatureFacts view={view} failedBindings={failedBindings} />
        </div>

        <div className="min-w-0">
          <section aria-labelledby="feature-related-title">
            <h4 id="feature-related-title" className={HEADING}>
              <Link2 className="size-3.5" aria-hidden />
              Related Features, and why
            </h4>
            {related.length > 0 ? (
              RELATION_KINDS.map((kind) => {
                const ofKind = related.filter((other) => other.reasons[0]!.kind === kind);
                if (ofKind.length === 0) return null;
                return (
                  <div key={kind} className="mt-3">
                    <p className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-sm">
                      <KindSample kind={kind} />
                      <span className="font-semibold">{KIND_TAG[kind]}</span>
                      <span className="text-xs text-muted-foreground">{KIND_NOTE[kind]}</span>
                    </p>
                    <ul className="mt-2 space-y-2">
                      {ofKind.map((other) => {
                        const where = elsewhere(other, home);
                        return (
                          <li
                            key={other.feature.featureId}
                            data-relation-kind={kind}
                            className="rounded-lg border border-border px-3 py-2 text-sm"
                          >
                            <Link href={featureWikiUrl(other.feature)} data-related-feature className={LINK}>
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
                  </div>
                );
              })
            ) : (
              <p className="mt-3 text-sm text-muted-foreground">
                No other Feature hands over to it or from it, links the same State chart or Page, or cites the
                same source file.
              </p>
            )}
          </section>
          <HandOvers view={view} />
        </div>
      </div>
    </article>
  );
}
