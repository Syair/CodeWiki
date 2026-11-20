import { Fragment } from "react";
import { FileCode, FileText, Waypoints } from "lucide-react";
import { RELATION_KINDS, type FeatureRelationKind } from "@/lib/wiki/feature-map/relations";
import type { FailedBinding } from "@/lib/wiki/map-integrator/binding-store";
import { featureWikiUrl } from "@/lib/wiki/placement/reader-url";
import type { FeatureView, RelatedFeatureView, RelationReasonView } from "@/lib/wiki/reader/feature-view";
import { Link } from "@/components/wiki/project-link";
import { ChartLinkRow, FeatureFacts, LINK, PageLinkRow, SUBHEADING } from "./feature-detail";
import { featureDomId, featureTitleDomId } from "./feature-dom-id";

const PATH = "rounded bg-muted px-1 py-px font-mono text-[12px] text-foreground [overflow-wrap:anywhere]";
const SIDE_TITLE = "text-sm font-semibold";

/*
 * Where there is room the three parts stand side by side, the Feature in
 * the middle: a bracket closes each side column and a short line joins it
 * to the Feature. Where there is not, they follow one another, the Feature
 * first. `@3xl` is the width the columns start at.
 *
 * The columns keep their own heights and start level, so the Feature stays
 * at the top however long a side column is.
 */
const BRACKET = "@3xl:row-start-1 @3xl:border-y @3xl:border-border @3xl:py-3";
const STUB = "hidden @3xl:absolute @3xl:top-9 @3xl:block @3xl:w-5 @3xl:border-t @3xl:border-border";

const KIND_ICON: Record<FeatureRelationKind, typeof Waypoints> = {
  "state-chart": Waypoints,
  page: FileText,
  "source-file": FileCode,
};

/** A source path that may break after any `/`, so a long one wraps between its folders. */
function SourcePath({ path }: { path: string }) {
  const parts = path.split("/");
  return (
    <code className={PATH}>
      {parts.map((part, index) => (
        <Fragment key={index}>
          {part}
          {index < parts.length - 1 && (
            <>
              /<wbr />
            </>
          )}
        </Fragment>
      ))}
    </code>
  );
}

/** `items` as a sentence's list: "a", "a and b", "a, b and c". */
function listed(items: React.ReactNode[]): React.ReactNode {
  return items.map((item, index) => (
    <Fragment key={index}>
      {index === 0 ? "" : index === items.length - 1 ? " and " : ", "}
      {item}
    </Fragment>
  ));
}

/** What a State chart reason names: the chart's task when the chart can be read, its id when it cannot. */
function chartName(reason: Extract<RelationReasonView, { kind: "state-chart" }>): string {
  return `“${reason.task ?? reason.chartId}”`;
}

/** Every reason of one kind in one sentence, so a pair that shares five files reads as one line. */
function ReasonsOfKind({ kind, reasons }: { kind: FeatureRelationKind; reasons: RelationReasonView[] }) {
  const Icon = KIND_ICON[kind];
  const charts = reasons.flatMap((reason) => (reason.kind === "state-chart" ? [chartName(reason)] : []));
  const pages = reasons.flatMap((reason) => (reason.kind === "page" ? [reason.page] : []));
  const titles = pages.flatMap((page) => (page ? [`“${page.title}”`] : []));
  const gone = pages.length - titles.length;
  const paths = reasons.flatMap((reason) =>
    reason.kind === "source-file" ? [<SourcePath key={reason.path} path={reason.path} />] : [],
  );

  return (
    <li className="flex items-start gap-1.5" data-relation-kind={kind}>
      <Icon className="mt-0.5 size-3.5 shrink-0" aria-hidden />
      <span>
        {kind === "state-chart" ? (
          <>
            Both link the State chart{charts.length === 1 ? "" : "s"} {listed(charts)}.
          </>
        ) : kind === "page" ? (
          <>
            Both link{" "}
            {listed([
              ...(titles.length > 0 ? [<>the Page{titles.length === 1 ? "" : "s"} {listed(titles)}</>] : []),
              // The map names the same Page id on both, and the wiki holds no Page of that id any more.
              ...(gone > 0 ? [gone === 1 ? "a Page that is not in this wiki any more" : `${gone} Pages that are not in this wiki any more`] : []),
            ])}
            .
          </>
        ) : (
          <>
            Both cite {listed(paths)} as Map evidence.
          </>
        )}
      </span>
    </li>
  );
}

function RelatedFeatureRow({ related }: { related: RelatedFeatureView }) {
  const { feature, domains, reasons } = related;
  return (
    <li>
      <Link href={featureWikiUrl(feature)} data-related-feature className={LINK}>
        {feature.name}
      </Link>
      <span className="block text-xs text-muted-foreground">
        {domains.length > 0 ? domains.map((domain) => domain.name).join(" › ") : "Not in a Feature domain"}
      </span>
      <ul className="mt-1 space-y-1 text-[13px] text-muted-foreground">
        {RELATION_KINDS.map((kind) => {
          const ofKind = reasons.filter((reason) => reason.kind === kind);
          return ofKind.length > 0 ? <ReasonsOfKind key={kind} kind={kind} reasons={ofKind} /> : null;
        })}
      </ul>
    </li>
  );
}

/**
 * The last layer of the drawn map: one Feature. What explains it stands on
 * one side, its State charts and its Pages. The Features that relate to it
 * stand on the other, each with the reason. Every link shown is resolved
 * against the Pages as they are on disk now, and what waits for a Page or a
 * State chart is said in words and is not a link.
 */
export function FeatureLayer({
  view,
  failedBindings = [],
}: {
  view: FeatureView;
  /** The bindings of this Feature that were refused and can be retried. */
  failedBindings?: readonly FailedBinding[];
}) {
  const { feature, pages, charts, related } = view;
  const titleId = featureTitleDomId(feature.featureId);
  const applicable = feature.stateCharts.applicability === "applicable";

  return (
    <article id={featureDomId(feature.featureId)} data-selected-feature aria-labelledby={titleId}>
      <p className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">Feature</p>
      {/* Focused when the layer opens, so a keyboard reader starts here. */}
      <h1 id={titleId} tabIndex={-1} className="mt-0.5 text-2xl font-semibold tracking-tight outline-none sm:text-3xl">
        {feature.name}
      </h1>

      <div className="mt-6 grid items-start gap-6 @3xl:grid-cols-[minmax(0,1fr)_minmax(0,18rem)_minmax(0,1fr)] @3xl:gap-0">
        <div className="relative @3xl:col-start-2 @3xl:row-start-1 @3xl:px-5">
          <span aria-hidden className={`${STUB} @3xl:left-0`} />
          <div className="rounded-xl border-2 border-primary/40 bg-primary/[0.05] px-4 py-3.5">
            <p className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
              User goal
            </p>
            <p className="mt-1 text-sm leading-relaxed">{feature.userGoal}</p>
          </div>
          <span aria-hidden className={`${STUB} @3xl:right-0`} />
        </div>

        <section
          aria-labelledby="feature-explained-title"
          className={`${BRACKET} @3xl:col-start-1 @3xl:rounded-r-2xl @3xl:border-r @3xl:pr-4`}
        >
          <h2 id="feature-explained-title" className={SIDE_TITLE}>
            What explains it
          </h2>
          <h3 className="mb-1.5 mt-3 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
            State charts
          </h3>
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
          <h3 className={SUBHEADING}>Pages</h3>
          {pages.length > 0 ? (
            <ul className="space-y-1.5 text-sm">
              {pages.map((link, index) => (
                <PageLinkRow key={index} link={link} returnTo={feature} />
              ))}
            </ul>
          ) : (
            <p className="text-sm text-muted-foreground">No Page explains this Feature yet.</p>
          )}
        </section>

        <section
          aria-labelledby="feature-related-title"
          className={`${BRACKET} @3xl:col-start-3 @3xl:rounded-l-2xl @3xl:border-l @3xl:pl-4`}
        >
          <h2 id="feature-related-title" className={SIDE_TITLE}>
            Related Features
          </h2>
          {related.length > 0 ? (
            <ul className="mt-3 space-y-3 text-sm">
              {related.map((other) => (
                <RelatedFeatureRow key={other.feature.featureId} related={other} />
              ))}
            </ul>
          ) : (
            <p className="mt-3 text-sm text-muted-foreground">
              No other Feature shares a State chart, a Page or a source file with this one.
            </p>
          )}
        </section>
      </div>

      <FeatureFacts view={view} failedBindings={failedBindings} />
    </article>
  );
}
