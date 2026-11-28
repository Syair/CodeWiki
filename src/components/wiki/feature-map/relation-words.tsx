import { Fragment } from "react";
import { ArrowRightLeft, FileCode, FileText, Waypoints } from "lucide-react";
import type { FeatureRelationKind } from "@/lib/wiki/feature-map/relations";
import type { RelationReasonView } from "@/lib/wiki/reader/feature-view-model";

/*
 * A relation said in words. Every relation the Feature map shows on a card
 * is also said here, in a sentence a screen reader reads and a reader with
 * no pointer sees, so the cards' borders and tags are never the only place
 * a relation is told.
 */

const PATH = "rounded bg-muted px-1 py-px font-mono text-[12px] text-foreground [overflow-wrap:anywhere]";

export const KIND_ICON: Record<FeatureRelationKind, typeof Waypoints> = {
  "state-chart": Waypoints,
  "hand-over": ArrowRightLeft,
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
export function listed(items: readonly React.ReactNode[]): React.ReactNode {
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

const s = (count: number) => (count === 1 ? "" : "s");

/** A Page the map names on both Features, and the wiki holds no Page of that id any more. */
const goneWords = (gone: number) =>
  gone === 1 ? "a Page that is not in this wiki any more" : `${gone} Pages that are not in this wiki any more`;

/** A hand-over in words, its direction kept: "“A” hands over to “B”". */
function handOverWords(reason: Extract<RelationReasonView, { kind: "hand-over" }>): string {
  return `“${reason.from.name}” hands over to “${reason.to.name}”`;
}

/**
 * Every reason two Features relate, in one sentence: "Both link the Pages
 * “A” and “B” and cite src/a.ts." The State charts come first, as the
 * strongest reason does. A hand-over has a direction, so it is a sentence of
 * its own before the rest: "“A” hands over to “B”."
 */
export function ReasonSentence({ reasons }: { reasons: readonly RelationReasonView[] }) {
  const handOvers = reasons.flatMap((reason) => (reason.kind === "hand-over" ? [handOverWords(reason)] : []));
  const shared = reasons.filter((reason) => reason.kind !== "hand-over");
  if (handOvers.length === 0) return <SharedSentence reasons={shared} />;
  return (
    <>
      {listed(handOvers)}.{shared.length > 0 && <> <SharedSentence reasons={shared} /></>}
    </>
  );
}

function SharedSentence({ reasons }: { reasons: readonly RelationReasonView[] }) {
  const charts = reasons.flatMap((reason) => (reason.kind === "state-chart" ? [chartName(reason)] : []));
  const pages = reasons.flatMap((reason) => (reason.kind === "page" ? [reason.page] : []));
  const titles = pages.flatMap((page) => (page ? [`“${page.title}”`] : []));
  const gone = pages.length - titles.length;
  const paths = reasons.flatMap((reason) =>
    reason.kind === "source-file" ? [<SourcePath key={reason.path} path={reason.path} />] : [],
  );

  const linked = [
    ...(charts.length > 0 ? [<>the State chart{s(charts.length)} {listed(charts)}</>] : []),
    ...(titles.length > 0 ? [<>the Page{s(titles.length)} {listed(titles)}</>] : []),
    ...(gone > 0 ? [goneWords(gone)] : []),
  ];
  const link = linked.length > 0 ? <>link {listed(linked)}</> : null;
  const cite = paths.length > 0 ? <>cite {listed(paths)} as Map evidence</> : null;
  return (
    <>
      Both {link}
      {/* A comma keeps the second "and" from reading as one more thing linked. */}
      {link && cite ? (linked.length > 1 ? ", and " : " and ") : ""}
      {cite}.
    </>
  );
}

/** One shared thing as the head of a tie names it: "The Page “Outline pipeline”". */
export function ThingName({ reason, lead = true }: { reason: RelationReasonView; lead?: boolean }) {
  const the = lead ? "The" : "the";
  switch (reason.kind) {
    case "state-chart":
      return (
        <>
          {the} State chart {chartName(reason)}
        </>
      );
    case "page":
      return reason.page ? (
        <>
          {the} Page “{reason.page.title}”
        </>
      ) : (
        <>{lead ? "A" : "a"} Page that is not in this wiki any more</>
      );
    case "hand-over":
      return <>{lead ? "The" : "the"} hand-over from “{reason.from.name}” to “{reason.to.name}”</>;
    case "source-file":
      return lead ? (
        <>
          The source file <SourcePath path={reason.path} />
        </>
      ) : (
        <SourcePath path={reason.path} />
      );
  }
}
