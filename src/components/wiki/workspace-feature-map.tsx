import type { ReactNode } from "react";
import { ArrowRightLeft, Cable, ChevronRight, ExternalLink, Map as MapIcon, Unplug, X } from "lucide-react";
import type { Rect } from "@/lib/util/flow-layout";
import { referenceDisplayLabel } from "@/lib/wiki/page/schema";
import { withSearchParams } from "@/lib/wiki/page/page-url";
import { DEFAULT_IMPACT_FORM, impactFormParams } from "@/lib/wiki/workspace-impact/request-form";
import { workspaceImpactMemberId } from "@/lib/wiki/workspace-impact/scope";
import { workspaceMapUrl, workspaceUrl } from "@/lib/wiki/workspace/workspace-url";
import { routeName } from "@/lib/wiki/workspace/system-arrows";
import { isDrifted } from "@/lib/wiki/workspace/connection-drift-model";
import type { CallFold } from "@/lib/wiki/workspace/call-folds";
import { CONNECTION_VERB_WORDS, EXTERNAL_KIND_LABELS } from "@/lib/wiki/workspace/workspace-map-file";
// Types only: the map is read on the server, and its module reads the members' checkouts.
import type { WorkspaceMapView } from "@/lib/wiki/workspace/workspace-map-read";
import type { HandOverMovePlan } from "@/lib/wiki/workspace/hand-over-move";
import {
  aloneNodeId,
  externalAnchor,
  externalNodeId,
  featureNodeId,
  frameNodeId,
  isDrawn,
  noteNodeId,
  workspacePath,
  type CallGap,
  type HandOverGap,
  type WorkspaceCall,
  type WorkspaceConnection,
  type WorkspaceConnectionSelection,
  type WorkspaceExternalBox,
  type WorkspaceExternalSelection,
  type WorkspaceFeature,
  type WorkspaceFeatureBox,
  type WorkspaceHandOver,
  type WorkspaceSelection,
} from "@/lib/wiki/workspace/workspace-map";
import { Link } from "@/components/wiki/project-link";
import { LINK } from "@/components/wiki/feature-map/feature-detail";
import { BOX_EMPHASIS, DASHES, FlowCanvas, placed, placedFrame, type FlowEmphasis } from "@/components/wiki/feature-map/flow-canvas";
import { plural } from "@/components/wiki/feature-map/plural";
import { connectionSentence, ConnectionEvidenceList, ConnectionWords } from "@/components/wiki/workspace-connection-words";
import {
  ReverifyConnection,
  WorkspaceConnections,
  type FeatureChoice,
  type MemberChoice,
} from "@/components/wiki/workspace-connections";
import { WorkspaceExternals } from "@/components/wiki/workspace-externals";
import { WorkspaceReview } from "@/components/wiki/workspace-review";
import { WorkspaceHandOverMove } from "@/components/wiki/workspace-hand-over-move";
import { WorkspaceRelationshipDiscovery } from "@/components/wiki/workspace-relationship-discovery";
import { WorkspaceLinking } from "@/components/wiki/workspace-linking";
import {
  CallFoldCanvas,
  CallFoldSwitch,
  CallFoldView,
  FoldedCallItem,
  FoldedCallsSummary,
} from "@/components/wiki/workspace-call-folds";
import {
  FilteredCanvas,
  MapDetailPanel,
  MapSelectionFocus,
  MapFilterBar,
  MapFilterView,
  type MapSubject,
} from "@/components/wiki/workspace-map-panel";

const FOCUS = "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";
const KICKER = "text-[11px] font-semibold uppercase tracking-wider text-muted-foreground";
const CHIP =
  "ml-1.5 rounded border border-amber-600/50 px-1 text-[11px] font-medium text-amber-800 dark:border-amber-400/50 dark:text-amber-300";

type Workspace = { id: string; name: string };

/**
 * What every list of Connections reads besides the Connections: the
 * Workspace, its members' names for a citation, the revision of the file
 * a re-verify is built on (null when the file cannot be written), and the
 * API call requests the map draws as a Connection.
 */
type ConnectionReading = {
  workspace: string;
  memberNames: ReadonlyMap<string, string>;
  revision: string | null;
  folds: readonly CallFold[];
};

/**
 * The API call requests the map draws as this Connection, behind a count:
 * each with the request and the route it reaches, so the evidence the fold
 * leaves off the map is one click away.
 */
function FoldedCalls({ workspace, folds }: { workspace: string; folds: readonly CallFold[] }) {
  const count = folds.reduce((sum, fold) => sum + fold.covered.evidence.length, 0);
  return (
    <details className="mt-1 pl-4 text-sm" data-folded-calls>
      <summary className={`cursor-pointer rounded text-xs text-muted-foreground hover:text-foreground ${FOCUS}`}>
        <FoldedCallsSummary count={count} />
      </summary>
      <ul className="mt-1 space-y-1">
        {folds.map((fold) => (
          <li key={fold.call} aria-label={callSentence(fold.covered)}>
            <CallWords workspace={workspace} call={fold.covered} />
          </li>
        ))}
      </ul>
    </details>
  );
}

/** One Connection in a list: its words, the citations whose code drifted, and re-verify where it settles it. */
function ConnectionItem({ reading, connection }: { reading: ConnectionReading; connection: WorkspaceConnection }) {
  const folds = reading.folds.filter((fold) => fold.connectionId === connection.connection.connectionId);
  const sentence = connectionSentence(connection);
  return (
    <li aria-label={sentence} data-connection-item={connection.connection.connectionId}>
      <ConnectionWords workspace={reading.workspace} connection={connection} memberNames={reading.memberNames} evidence="drifted" />
      {/* The keyboard's way to the Connection's panel: its label on the canvas is for the pointer. */}
      <Link
        href={selectConnectionUrl(reading.workspace, connection)}
        scroll={false}
        aria-label={`Details: ${sentence}`}
        className={`ml-1.5 text-xs ${LINK}`}
      >
        Details
      </Link>
      {folds.length > 0 && <FoldedCalls workspace={reading.workspace} folds={folds} />}
      {reading.revision !== null && (
        <div className="mt-1 pl-4">
          <ReverifyConnection workspaceId={reading.workspace} revision={reading.revision} connection={connection} />
        </div>
      )}
    </li>
  );
}

/** The map with a Feature selected. */
const selectUrl = (workspace: string, feature: Pick<WorkspaceFeature, "projectId" | "featureId">) =>
  workspaceMapUrl(workspace, { member: feature.projectId, feature: feature.featureId });

/** The map with a Connection selected. */
const selectConnectionUrl = (workspace: string, connection: WorkspaceConnection) =>
  workspaceMapUrl(workspace, { connection: connection.connection.connectionId });

/** One hand-over as a reader says it, naming the members only when it crosses two. */
export function handOverSentence(handOver: WorkspaceHandOver): string {
  const { from, to } = handOver;
  const across = from.projectId !== to.projectId;
  const where = (feature: WorkspaceFeature) => (across ? ` in ${feature.memberName}` : "");
  return `Done with ${from.name}${where(from)}, the user goes on to ${to.name}${where(to)}.${handOver.unverified ? " Not verified." : ""}`;
}

/** A Feature named in a sentence: a link that selects it, with its member when that is another one. */
function FeatureLink({ workspace, feature, member }: { workspace: string; feature: WorkspaceFeature; member: boolean }) {
  return (
    <>
      <Link href={selectUrl(workspace, feature)} scroll={false} className={LINK}>
        {feature.name}
      </Link>
      {member && <span className="text-muted-foreground"> in {feature.memberName}</span>}
    </>
  );
}

function HandOverWords({ workspace, handOver }: { workspace: string; handOver: WorkspaceHandOver }) {
  const across = handOver.from.projectId !== handOver.to.projectId;
  return (
    <>
      Done with <FeatureLink workspace={workspace} feature={handOver.from} member={across} />, the user goes on to{" "}
      <FeatureLink workspace={workspace} feature={handOver.to} member={across} />.
      {handOver.unverified && <span className={CHIP}>not verified</span>}
    </>
  );
}

/** The routes a call reaches, each once, in the order its requests reach them. */
const routesOf = (call: WorkspaceCall) => [...new Set(call.evidence.map(({ route }) => routeName(route)))];

/** The calls from one Feature to another as a reader says them. */
export function callSentence(call: WorkspaceCall): string {
  const guess = call.certainty === "guess" ? " A guess." : "";
  return `${call.from.name} in ${call.from.memberName} calls ${routesOf(call).join(", ")}, served by ${call.to.name} in ${call.to.memberName}.${guess}`;
}

/** One request and the route it reaches, where each is written. */
function CallEvidence({ call }: { call: WorkspaceCall }) {
  return (
    <ul className="mt-0.5 space-y-0.5 pl-4 text-xs text-muted-foreground">
      {call.evidence.map(({ call: request, route }, index) => (
        <li key={index}>
          <code className="font-mono">
            {request.file}:{request.line}
          </code>{" "}
          <code className="break-all font-mono">{request.text}</code> &rarr;{" "}
          <code className="font-mono">
            {route.file}:{route.line}
          </code>
        </li>
      ))}
    </ul>
  );
}

function CallWords({ workspace, call }: { workspace: string; call: WorkspaceCall }) {
  return (
    <>
      <FeatureLink workspace={workspace} feature={call.from} member /> calls{" "}
      <code className="font-mono text-xs">{routesOf(call).join(", ")}</code>, served by{" "}
      <FeatureLink workspace={workspace} feature={call.to} member />.
      {call.certainty === "guess" && <span className={CHIP}>a guess</span>}
      <CallEvidence call={call} />
    </>
  );
}

/** The way back to the Workspace, then the map, then the selected Feature; where the reader stands is no link. */
function Crumbs({ workspace, view }: { workspace: Workspace; view: WorkspaceMapView }) {
  const { selection, externalSelection, connectionSelection } = view;
  const connection = connectionSelection?.connection.connection;
  const selected = selection?.feature.name ?? externalSelection?.external.name ??
    (connection ? `Connection: ${CONNECTION_VERB_WORDS[connection.verb]}` : null);
  const place = {
    member: selection?.projectId,
    feature: selection?.feature.featureId,
    external: externalSelection?.external.key,
    connection: connection?.connectionId,
  };
  const trail: { name: string; href: string | null }[] = [
    { name: workspace.name, href: workspaceUrl(workspace.id, "overview", place) },
    { name: "Feature map", href: selected !== null ? workspaceMapUrl(workspace.id) : null },
    ...(selected !== null ? [{ name: selected, href: null }] : []),
  ];
  return (
    <nav aria-label="Levels of the Workspace map" className="mb-4 text-sm">
      <ol className="flex flex-wrap items-center gap-x-1.5 gap-y-1">
        {trail.map((crumb, index) => (
          <li key={index} className="flex min-w-0 items-center gap-1.5 [overflow-wrap:anywhere]">
            {index > 0 && <ChevronRight className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />}
            {crumb.href ? (
              <Link
                href={crumb.href}
                scroll={false}
                className={`min-w-0 rounded text-muted-foreground underline decoration-border underline-offset-2 hover:text-foreground ${FOCUS}`}
              >
                {crumb.name}
              </Link>
            ) : (
              <span aria-current={index === trail.length - 1 ? "location" : undefined} className="min-w-0 font-medium">
                {crumb.name}
              </span>
            )}
          </li>
        ))}
      </ol>
    </nav>
  );
}

/** `rect` placed inside the frame at `origin`. */
const inside = (rect: Rect, origin: Rect): Rect => ({ ...rect, x: rect.x - origin.x, y: rect.y - origin.y });

/** A Feature's box: a link that selects it, or, once it is selected, closes it. */
function FeatureNode({
  workspace,
  feature,
  emphasis,
  selected,
}: {
  workspace: string;
  feature: WorkspaceFeatureBox;
  emphasis: FlowEmphasis;
  selected: boolean;
}) {
  return (
    <Link
      href={selected ? workspaceMapUrl(workspace) : selectUrl(workspace, feature)}
      scroll={false}
      aria-current={selected ? "true" : undefined}
      data-feature-box={feature.name}
      data-emphasis={selected ? "selected" : emphasis}
      className={`flex h-full flex-col justify-center rounded-lg border px-2.5 text-center shadow-sm transition-[border-color,box-shadow] motion-reduce:transition-none hover:border-foreground/50 ${FOCUS} ${BOX_EMPHASIS[selected ? "selected" : emphasis]}`}
    >
      <span className="line-clamp-4 text-[13px] font-medium leading-[18px]">{feature.name}</span>
      {feature.domainName && (
        <span className="mt-0.5 truncate text-[11px] leading-4 text-muted-foreground">{feature.domainName}</span>
      )}
    </Link>
  );
}

/** An External as a reader hears its box. */
export function externalSentence(
  external: Pick<WorkspaceExternalBox, "name" | "kind" | "key"> & { unverified?: boolean },
): string {
  const sentence = `External ${external.name}: ${EXTERNAL_KIND_LABELS[external.kind].toLowerCase()}, key ${external.key}.`;
  return external.unverified ? `${sentence} Not verified.` : sentence;
}

/**
 * An External's box, outside every frame: a link that selects it, which
 * lights every path through it and opens what it connects with; once it is
 * selected, the link closes it.
 */
function ExternalNode({
  workspace,
  external,
  emphasis,
  selected,
}: {
  workspace: string;
  external: WorkspaceExternalBox;
  emphasis: FlowEmphasis;
  selected: boolean;
}) {
  return (
    <Link
      href={selected ? workspaceMapUrl(workspace) : workspaceMapUrl(workspace, { external: external.key })}
      scroll={false}
      aria-label={externalSentence(external)}
      aria-current={selected ? "true" : undefined}
      data-external-box={external.key}
      data-emphasis={selected ? "selected" : emphasis}
      className={`flex h-full flex-col justify-center rounded-lg border-2 border-double px-2.5 text-center shadow-sm transition-[border-color,box-shadow] motion-reduce:transition-none hover:border-foreground/50 ${FOCUS} ${
        selected
          ? BOX_EMPHASIS.selected
          : emphasis === "faded"
            ? BOX_EMPHASIS.faded
            : emphasis === "lit"
              ? "border-primary/70 bg-card"
              : "border-sky-700/60 bg-card dark:border-sky-300/60"
      }`}
    >
      <span className="text-[11px] font-semibold uppercase leading-4 tracking-wider text-muted-foreground">
        {EXTERNAL_KIND_LABELS[external.kind]}
        {external.unverified && <span className="normal-case tracking-normal text-amber-800 dark:text-amber-300"> · not verified</span>}
      </span>
      <span className="line-clamp-3 text-[13px] font-medium leading-[18px]">{external.name}</span>
      <span className="truncate font-mono text-[11px] leading-4 text-muted-foreground">{external.key}</span>
    </Link>
  );
}

/**
 * Every member's Features on one diagram: each member a frame of its
 * Features that a line joins, every hand-over an arrow from one Feature to
 * the next, dashed across members, every API call a dotted arrow from the
 * calling Feature to the one that serves it, every Connection a dash-dot
 * arrow labelled with its verb, and each member's other Features one "+N"
 * box that leads to their list. Each External is a box outside every frame.
 * A selected Feature or External lights the whole path through it, in any
 * member and through any External, and fades the rest.
 */
function MapCanvas({
  workspace,
  laid,
  selectedId,
  selectedConnection,
}: {
  workspace: string;
  laid: WorkspaceMapView["laid"];
  /** The box selected, a Feature or an External. */
  selectedId: string | null;
  /** The Connection selected instead: its arrow and its two ends are lit. */
  selectedConnection: WorkspaceConnectionSelection | null;
}) {
  const { flow, layout, labels } = laid;
  const path = selectedConnection ? selectedConnection.lit : selectedId ? workspacePath(flow.arrows, selectedId) : null;
  const selectedArrow = selectedConnection ? `connection:${selectedConnection.connection.connection.connectionId}` : null;
  const emphasis = (id: string): FlowEmphasis => (path === null ? "plain" : path.boxes.has(id) ? "lit" : "faded");
  const connections = flow.arrows.flatMap((arrow) => (arrow.kind === "connection" ? [arrow] : []));
  return (
    <FlowCanvas
      layout={layout}
      label="Every member's Features, every External, and every line between two of them"
      arrows={flow.arrows.map((arrow) => ({
        id: arrow.id,
        emphasis: path === null ? "plain" : path.arrows.has(arrow.id) ? "lit" : "faded",
        line: arrow.kind === "connection" ? "dash-dot" : arrow.kind === "call" ? "dotted" : arrow.acrossMembers ? "dashed" : undefined,
        ...(arrow.kind === "connection" && { tone: "connection" as const }),
        data: {
          "data-arrow-kind": arrow.kind,
          "data-across-members": arrow.acrossMembers ? "true" : "false",
          "data-from": arrow.from,
          "data-to": arrow.to,
        },
      }))}
    >
      <ul aria-label="Members">
        {flow.frames.map((frame, index) => {
          const rect = layout.boxes[frameNodeId(frame.identity)];
          if (!rect) return null;
          const note = layout.boxes[noteNodeId(frame.identity)];
          const alone = layout.boxes[aloneNodeId(frame.identity)];
          const holdsSelected = frame.alone.some((feature) => feature.id === selectedId);
          return (
            <li
              key={frame.identity}
              data-member-frame={frame.name}
              style={placedFrame(rect)}
              className={`rounded-xl border ${frame.projectId ? "border-border bg-background/70" : "border-dashed border-border"}`}
            >
              <p className="truncate px-3 pt-1.5 text-xs font-semibold leading-5 text-foreground/85">{frame.name}</p>
              {note && (
                <p
                  style={placed(inside(note, rect))}
                  data-member-note
                  className="flex items-center px-2.5 text-xs leading-4 text-muted-foreground"
                >
                  {frame.note}
                </p>
              )}
              {frame.features.length > 0 && (
                <ul aria-label={`Features of ${frame.name} that hand over`}>
                  {frame.features.map((feature) => {
                    const box = layout.boxes[feature.id];
                    if (!box) return null;
                    return (
                      <li key={feature.id} style={placed(inside(box, rect))}>
                        <FeatureNode
                          workspace={workspace}
                          feature={feature}
                          emphasis={emphasis(feature.id)}
                          selected={feature.id === selectedId}
                        />
                      </li>
                    );
                  })}
                </ul>
              )}
              {alone && (
                <a
                  href={`#workspace-map-alone-${index}`}
                  style={placed(inside(alone, rect))}
                  data-alone-box={frame.name}
                  className={`flex items-center justify-center gap-1 rounded-lg border border-dashed px-2 text-center text-[13px] ${FOCUS} ${
                    holdsSelected
                      ? BOX_EMPHASIS.selected
                      : path
                        ? "border-border/50 text-muted-foreground"
                        : "border-muted-foreground/60 bg-card hover:border-foreground/50"
                  }`}
                >
                  <span className="font-medium">+{frame.alone.length}</span>
                  <span className="text-xs text-muted-foreground">with no hand-over</span>
                </a>
              )}
            </li>
          );
        })}
      </ul>
      {flow.externals.length > 0 && (
        <ul aria-label="Externals on the map">
          {flow.externals.map((external) => {
            const box = layout.boxes[external.id];
            if (!box) return null;
            return (
              <li key={external.id} style={placed(box)}>
                <ExternalNode
                  workspace={workspace}
                  external={external}
                  emphasis={emphasis(external.id)}
                  selected={external.id === selectedId}
                />
              </li>
            );
          })}
        </ul>
      )}
      {/* The verb on each Connection's line. The sentence it belongs to is read from the list under the map. */}
      {connections.map((arrow) => {
        const rect = layout.arrows[arrow.id]?.label;
        if (!rect || !labels[arrow.id]) return null;
        const lit = path === null || path.arrows.has(arrow.id);
        const selected = arrow.id === selectedArrow;
        const drift = arrow.connection.verdict?.state;
        // A drifted one keeps its colour when faded: drift is what the reader must not miss.
        const tone =
          drift === "broken"
            ? "font-medium not-italic text-rose-800 ring-1 ring-rose-500/60 dark:text-rose-200"
            : drift === "stale"
              ? "font-medium not-italic text-amber-800 ring-1 ring-amber-500/60 dark:text-amber-200"
              : lit
                ? "text-sky-800 dark:text-sky-200"
                : "text-muted-foreground";
        return (
          // A pointer's way to the Connection's panel. Out of the tab order and hidden from a screen
          // reader: each Connection is a sentence with its own "Details" link in the list under the map.
          <Link
            key={arrow.id}
            href={selected ? workspaceMapUrl(workspace) : selectConnectionUrl(workspace, arrow.connection)}
            scroll={false}
            aria-hidden
            tabIndex={-1}
            style={placed(rect)}
            data-connection-label={arrow.id}
            {...(selected && { "data-selected": "true" })}
            {...(isDrifted(drift) && { "data-connection-drift": drift })}
            className={`truncate rounded bg-canvas px-1 text-center text-[11px] italic leading-[18px] hover:underline ${tone} ${
              selected ? "ring-2 ring-primary" : ""
            }`}
          >
            {labels[arrow.id]}
          </Link>
        );
      })}
    </FlowCanvas>
  );
}

/**
 * The map, drawn with the API call requests an approved Connection cites
 * folded into it unless the reader asks for the raw arrows, and read out
 * under it: the selected Feature or External, the lines across members as
 * sentences, and what the map cannot draw.
 */
function OverviewDiagram({
  workspace,
  view,
  reading,
  detail,
  externals,
}: {
  workspace: string;
  view: WorkspaceMapView;
  reading: ConnectionReading;
  /** The selected Feature, Connection or External: beside the canvas on a wide screen, under it on a narrow one. */
  detail: ReactNode;
  /** Where the Externals are read and edited, under the diagram that draws them. */
  externals: ReactNode;
}) {
  const { flow } = view.laid;
  const { selection, externalSelection, connectionSelection } = view;
  const selectedId = selection
    ? featureNodeId(selection.projectId, selection.feature.featureId)
    : externalSelection
      ? externalNodeId(externalSelection.external.key)
      : null;
  const handOvers = flow.arrows.flatMap((arrow) => (arrow.kind === "hand-over" ? [arrow] : []));
  const across = handOvers.filter((arrow) => arrow.acrossMembers);
  const within = handOvers.filter((arrow) => !arrow.acrossMembers);
  // Every call, whole: a fold changes how a request is drawn, never whether it is listed.
  const calls = (view.rawLaid ?? view.laid).flow.arrows.flatMap((arrow) => (arrow.kind === "call" ? [arrow] : []));
  const connections = flow.arrows.flatMap((arrow) => (arrow.kind === "connection" ? [arrow] : []));
  const connectionGaps = view.connections.filter((connection) => !isDrawn(connection));
  const lonely = flow.frames.filter((frame) => frame.alone.length > 0);
  const { foldedByCall } = view.callTotals;
  const canvas = (laid: WorkspaceMapView["laid"]) => (
    <MapCanvas workspace={workspace} laid={laid} selectedId={selectedId} selectedConnection={connectionSelection} />
  );
  const body = (
    <>
      {/* The canvas and the panel share a row on a wide screen and stack on a narrow one. */}
      <div className={detail ? "lg:grid lg:grid-cols-[minmax(0,1fr)_minmax(18rem,24rem)] lg:items-start lg:gap-5" : ""}>
        <div className="min-w-0" data-map-canvas-area>
          {view.rawLaid && <CallFoldSwitch totals={view.callTotals} />}
          <MapFilterBar totals={view.callTotals} />
          <FilteredCanvas>
            {view.rawLaid ? <CallFoldCanvas folded={canvas(view.laid)} raw={canvas(view.rawLaid)} /> : canvas(view.laid)}
          </FilteredCanvas>
        </div>
        {detail}
      </div>
      {/* The lists under the map say the same names, routes and paths as the panel: they break anywhere too. */}
      <div className="[overflow-wrap:anywhere]">

      {externals}

      <section aria-labelledby="workspace-map-across" className="mt-5">
        <h2 id="workspace-map-across" className="flex items-center gap-1.5 text-sm font-semibold">
          <ArrowRightLeft className="size-3.5" aria-hidden />
          User Hand-overs between members
        </h2>
        {across.length > 0 ? (
          <ul className="mt-2 space-y-1 text-sm" data-across-hand-overs>
            {across.map((arrow) => (
              <li key={arrow.id}>
                <HandOverWords workspace={workspace} handOver={arrow.handOver} />
              </li>
            ))}
          </ul>
        ) : (
          <p className="mt-2 text-sm text-muted-foreground">No member&rsquo;s Feature hands over to another member&rsquo;s.</p>
        )}
      </section>

      <section aria-labelledby="workspace-map-calls" className="mt-5">
        <h2 id="workspace-map-calls" className="flex items-center gap-1.5 text-sm font-semibold">
          <Unplug className="size-3.5" aria-hidden />
          Observed HTTP calls between members
        </h2>
        {view.truncatedMembers.length > 0 && (
          <p className="mt-2 text-sm text-amber-800 dark:text-amber-300">
            The HTTP scan was incomplete for {view.truncatedMembers.join(", ")}. Some requests or routes may be missing.
          </p>
        )}
        {calls.length > 0 ? (
          <ul className="mt-2 space-y-2 text-sm" data-calls>
            {calls.map((arrow) => {
              const folded = foldedByCall[arrow.id] ?? 0;
              return folded > 0 ? (
                <FoldedCallItem key={arrow.id} sentence={callSentence(arrow.call)} folded={folded} of={arrow.call.evidence.length}>
                  <CallWords workspace={workspace} call={arrow.call} />
                </FoldedCallItem>
              ) : (
                <li key={arrow.id} aria-label={callSentence(arrow.call)}>
                  <CallWords workspace={workspace} call={arrow.call} />
                </li>
              );
            })}
          </ul>
        ) : (
          <p className="mt-2 text-sm text-muted-foreground">
            {view.callGaps.length > 0
              ? "The observed requests could not be matched to Feature pairs. See the gaps below."
              : "No matching requests were found in the scanned files cited by Features."}
          </p>
        )}
      </section>

      <section aria-labelledby="workspace-map-connections" className="mt-5">
        <h2 id="workspace-map-connections" className="flex items-center gap-1.5 text-sm font-semibold">
          <Cable className="size-3.5" aria-hidden />
          Recorded Connections on the map
        </h2>
        {connections.length > 0 ? (
          <ul className="mt-2 space-y-1.5 text-sm" data-connections-drawn>
            {connections.map((arrow) => (
              <ConnectionItem key={arrow.id} reading={reading} connection={arrow.connection} />
            ))}
          </ul>
        ) : (
          <p className="mt-2 text-sm text-muted-foreground">
            No Connection joins a Feature or an External to another on this map.
          </p>
        )}
      </section>

      {/* What the solid arrows inside a frame show, for a screen reader. */}
      <ul aria-label="Hand-overs inside one member" className="sr-only">
        {within.map((arrow) => (
          <li key={arrow.id}>{handOverSentence(arrow.handOver)}</li>
        ))}
      </ul>

      {lonely.length > 0 && (
        <section aria-labelledby="workspace-map-alone" className="mt-5">
          <h2 id="workspace-map-alone" className="text-sm font-semibold">
            Features with no line
          </h2>
          <dl className="mt-2 space-y-2 text-sm">
            {flow.frames.map((frame, index) =>
              frame.alone.length > 0 ? (
                <div key={frame.identity} id={`workspace-map-alone-${index}`} className="scroll-mt-4">
                  <dt className={KICKER}>
                    {frame.name} · {plural(frame.alone.length, "Feature")}
                  </dt>
                  <dd className="mt-1 flex flex-wrap gap-x-4 gap-y-1" data-alone-list={frame.name}>
                    {frame.alone.map((feature) => (
                      <Link
                        key={feature.id}
                        href={selectUrl(workspace, feature)}
                        scroll={false}
                        aria-current={feature.id === selectedId ? "true" : undefined}
                        className={LINK}
                      >
                        {feature.name}
                      </Link>
                    ))}
                  </dd>
                </div>
              ) : null,
            )}
          </dl>
        </section>
      )}

      {view.gaps.length > 0 && <Gaps workspace={workspace} gaps={view.gaps} />}
      {view.callGaps.length > 0 && <CallGaps gaps={view.callGaps} />}
      {connectionGaps.length > 0 && <ConnectionGaps reading={reading} gaps={connectionGaps} />}
      </div>
    </>
  );
  // Everything below the map that says how a request is drawn reads the way it is drawn now. Always
  // mounted: the first fold must not remount the review and the editors it wraps.
  return (
    <CallFoldView foldable={view.rawLaid !== null}>
      <MapFilterView>{body}</MapFilterView>
    </CallFoldView>
  );
}

/** Connections with an end the map does not hold now: named, never drawn as an arrow to nothing. */
function ConnectionGaps({ reading, gaps }: { reading: ConnectionReading; gaps: readonly WorkspaceConnection[] }) {
  return (
    <section aria-labelledby="workspace-map-connection-gaps" className="mt-5">
      <h2 id="workspace-map-connection-gaps" className="text-sm font-semibold">
        Connections the map cannot draw
      </h2>
      <ul className="mt-2 space-y-1 text-sm" data-connection-gaps>
        {gaps.map((connection) => (
          <ConnectionItem key={connection.connection.connectionId} reading={reading} connection={connection} />
        ))}
      </ul>
    </section>
  );
}

/** A Feature's or an External's Connections one way, each with its note. */
function ConnectionList({
  title,
  empty,
  reading,
  connections,
  data,
}: {
  title: string;
  empty: string;
  reading: ConnectionReading;
  connections: readonly WorkspaceConnection[];
  data: string;
}) {
  return (
    <>
      <p className="mt-3 text-sm font-semibold">{title}</p>
      {connections.length > 0 ? (
        <ul className="mt-1 space-y-1.5 text-sm" {...{ [data]: "" }}>
          {connections.map((connection) => (
            <ConnectionItem key={connection.connection.connectionId} reading={reading} connection={connection} />
          ))}
        </ul>
      ) : (
        <p className="mt-1 text-sm text-muted-foreground">{empty}</p>
      )}
    </>
  );
}

/**
 * The head of every panel: what kind of thing is selected, its name as the
 * panel's heading (which the panel focuses on a new selection), the actions a
 * caller adds about it, and the way to close it.
 */
function PanelHeader({
  kicker,
  title,
  titleId,
  up,
  actions,
}: {
  kicker: ReactNode;
  title: ReactNode;
  titleId: string;
  up: string;
  /** What a caller offers about the selection, beside Close; nothing by default. */
  actions?: ReactNode;
}) {
  return (
    // The buttons share a row with the kicker, not the title, so a long name keeps the panel's full width.
    <div className="flex flex-wrap items-start justify-between gap-x-3">
      <p className={`min-w-0 flex-1 pt-0.5 ${KICKER} [overflow-wrap:anywhere]`}>{kicker}</p>
      <h2
        id={titleId}
        tabIndex={-1}
        className="order-last mt-1 w-full text-lg font-semibold leading-snug tracking-tight outline-none [overflow-wrap:anywhere]"
      >
        {title}
      </h2>
      <div className="flex shrink-0 items-center gap-1.5">
        {actions}
        <Link
          href={up}
          scroll={false}
          aria-keyshortcuts="Escape"
          className={`inline-flex shrink-0 items-center gap-1 rounded-md border border-border px-2 py-0.5 text-xs text-muted-foreground hover:text-foreground ${FOCUS}`}
        >
          <X className="size-3.5" aria-hidden />
          Close
          <kbd aria-hidden className="ml-0.5 rounded border border-border px-1 font-sans text-[10px] leading-4">
            Esc
          </kbd>
        </Link>
      </div>
    </div>
  );
}

/** The selected External: what it is, and every Connection from and to it. */
function ExternalDetail({
  reading,
  selected,
  up,
  actions,
}: {
  reading: ConnectionReading;
  selected: WorkspaceExternalSelection;
  up: string;
  actions?: ReactNode;
}) {
  const { external, index, connectionsOut, connectionsIn } = selected;
  return (
    <article
      aria-labelledby={PANEL_TITLE.external}
      data-selected-external={external.key}
      className={PANEL}
    >
      <PanelHeader
        kicker={`External · ${EXTERNAL_KIND_LABELS[external.kind]}`}
        title={external.name}
        titleId={PANEL_TITLE.external}
        up={up}
        actions={actions}
      />
      <p className="mt-0.5 break-all font-mono text-xs text-muted-foreground">{external.key}</p>
      {external.note && <p className="mt-3 whitespace-pre-line text-[15px] leading-relaxed">{external.note}</p>}
      <ConnectionList
        title="Connects to"
        empty="It connects to nothing on this map."
        reading={reading}
        connections={connectionsOut}
        data="data-connections-out"
      />
      <ConnectionList
        title="Reached by"
        empty="No Connection reaches it."
        reading={reading}
        connections={connectionsIn}
        data="data-connections-in"
      />
      <a href={`#${externalAnchor(index)}`} className={`mt-5 inline-flex items-center gap-1.5 text-sm ${LINK}`}>
        Edit it in the Externals list
      </a>
    </article>
  );
}

function Gaps({ workspace, gaps }: { workspace: string; gaps: readonly HandOverGap[] }) {
  return (
    <section aria-labelledby="workspace-map-gaps" className="mt-5">
      <h2 id="workspace-map-gaps" className="text-sm font-semibold">
        Hand-overs the map cannot draw
      </h2>
      <ul className="mt-2 space-y-1 text-sm" data-hand-over-gaps>
        {gaps.map((gap, index) => (
          <li key={index}>
            <FeatureLink workspace={workspace} feature={gap.from} member /> hands over to Feature{" "}
            <code className="font-mono text-xs">{gap.featureId}</code>: <span className="text-muted-foreground">{gap.reason}</span>
            {gap.unverified && <span className={CHIP}>not verified</span>}
          </li>
        ))}
      </ul>
    </section>
  );
}

/** Requests between members that land on no Feature: the map says so rather than guess one. */
function CallGaps({ gaps }: { gaps: readonly CallGap[] }) {
  return (
    <section aria-labelledby="workspace-map-call-gaps" className="mt-5">
      <h2 id="workspace-map-call-gaps" className="text-sm font-semibold">
        Calls the map cannot put on a Feature
      </h2>
      <ul className="mt-2 space-y-1 text-sm" data-call-gaps>
        {gaps.map(({ fromMember, toMember, evidence, reason }, index) => (
          <li key={index}>
            {fromMember} <code className="font-mono text-xs">{evidence.call.file}:{evidence.call.line}</code> calls{" "}
            <code className="font-mono text-xs">{routeName(evidence.route)}</code> of {toMember}:{" "}
            <span className="text-muted-foreground">{reason}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}

/** The selected Feature: where its user goes on to and comes from on the whole map, and the way to its own project. */
function SelectionDetail({
  workspace,
  reading,
  selection,
  up,
  selectionUrl,
  actions,
}: {
  workspace: string;
  reading: ConnectionReading;
  selection: WorkspaceSelection;
  /** The URL that closes it: the map with nothing selected. */
  up: string;
  /** Whether a link by its member's Project id opens that member's own checkout here. */
  selectionUrl: string | null;
  actions?: ReactNode;
}) {
  const { feature, projectId, memberName, goesTo, reachedFrom, calls, calledBy, connectionsOut, connectionsIn } = selection;
  const memberOf = (other: WorkspaceFeature) => other.projectId !== projectId;
  const domain = selection.domains[0]?.name ?? null;
  const impact = impactFormParams({
    ...DEFAULT_IMPACT_FORM,
    member: workspaceImpactMemberId(workspace, selection.memberIdentity),
    mode: "seeds",
    seeds: [{ kind: "feature", featureId: feature.featureId }],
  }, { member: projectId, feature: feature.featureId });
  return (
    <article aria-labelledby={PANEL_TITLE.feature} data-selected-feature className={PANEL}>
      <PanelHeader
        kicker={`Feature of ${memberName}${domain ? ` · ${domain}` : ""}`}
        title={feature.name}
        titleId={PANEL_TITLE.feature}
        up={up}
        actions={actions}
      />
      <p className="mt-3 text-[15px] leading-relaxed">{feature.userGoal}</p>
      <Link href={withSearchParams(workspaceUrl(workspace, "impact"), impact)} className={`${LINK} mt-2 inline-block text-sm`}>
        Analyse impact
      </Link>

      <p className="mt-4 text-sm font-semibold">Goes on to</p>
      {goesTo.length > 0 ? (
        <ul className="mt-1 space-y-1 text-sm" data-goes-to>
          {goesTo.map((entry, index) => (
            <li key={index}>
              {entry.kind === "feature" ? (
                <FeatureLink workspace={workspace} feature={entry.feature} member={memberOf(entry.feature)} />
              ) : (
                <>
                  Feature <code className="font-mono text-xs">{entry.featureId}</code>:{" "}
                  <span className="text-muted-foreground">{entry.reason}</span>
                </>
              )}
              {entry.unverified && <span className={CHIP}>not verified</span>}
            </li>
          ))}
        </ul>
      ) : (
        <p className="mt-1 text-sm text-muted-foreground">No Feature: the user does not go on to another from here.</p>
      )}
      <p className="mt-3 text-sm font-semibold">Reached from</p>
      {reachedFrom.length > 0 ? (
        <ul className="mt-1 space-y-1 text-sm" data-reached-from>
          {reachedFrom.map((source, index) => (
            <li key={index}>
              <FeatureLink workspace={workspace} feature={source} member={memberOf(source)} />
            </li>
          ))}
        </ul>
      ) : (
        <p className="mt-1 text-sm text-muted-foreground">No Feature on this map hands over to this one.</p>
      )}
      {calls.length > 0 && (
        <>
          <p className="mt-3 text-sm font-semibold">Calls</p>
          <ul className="mt-1 space-y-1.5 text-sm" data-calls-out>
            {calls.map((call, index) => (
              <li key={index}>
                <code className="font-mono text-xs">{routesOf(call).join(", ")}</code> of{" "}
                <FeatureLink workspace={workspace} feature={call.to} member />
                {call.certainty === "guess" && <span className={CHIP}>a guess</span>}
                <CallEvidence call={call} />
              </li>
            ))}
          </ul>
        </>
      )}
      {calledBy.length > 0 && (
        <>
          <p className="mt-3 text-sm font-semibold">Called by</p>
          <ul className="mt-1 space-y-1.5 text-sm" data-called-by>
            {calledBy.map((call, index) => (
              <li key={index}>
                <FeatureLink workspace={workspace} feature={call.from} member />, on{" "}
                <code className="font-mono text-xs">{routesOf(call).join(", ")}</code>
                {call.certainty === "guess" && <span className={CHIP}>a guess</span>}
                <CallEvidence call={call} />
              </li>
            ))}
          </ul>
        </>
      )}

      <ConnectionList
        title="Connects to"
        empty="It makes no Connection to an External or another member."
        reading={reading}
        connections={connectionsOut}
        data="data-connections-out"
      />
      <ConnectionList
        title="Reached by Connections"
        empty="No Connection reaches it."
        reading={reading}
        connections={connectionsIn}
        data="data-connections-in"
      />

      <dl className="mt-4 space-y-2 text-sm">
        <div>
          <dt className={KICKER}>Outcome</dt>
          <dd className="mt-0.5">{feature.expectedOutcome}</dd>
        </div>
        <div>
          <dt className={KICKER}>Boundary</dt>
          <dd className="mt-0.5">{feature.boundary}</dd>
        </div>
      </dl>

      <p className="mt-4 text-sm font-semibold">Map evidence</p>
      {feature.evidence.length > 0 ? (
        <ul className="mt-1 space-y-0.5 text-xs text-muted-foreground" data-feature-evidence>
          {feature.evidence.map((entry, index) => (
            <li key={index}>
              <code className="break-all font-mono">{referenceDisplayLabel(entry.reference)}</code>
              {entry.capture.state === "captured" ? (
                <span> · captured at {entry.capture.snapshot.commit}</span>
              ) : (
                <span className={CHIP}>not captured</span>
              )}
            </li>
          ))}
        </ul>
      ) : (
        <p className="mt-1 text-sm text-muted-foreground">Its member&rsquo;s map cites no code for it.</p>
      )}

      {/* The map is read here and changed nowhere: a change is made in the member's own Feature map. */}
      {selectionUrl ? (
        // The words shrink and wrap beside the icon: a member's name may be one long unbroken token.
        <a href={selectionUrl} data-open-in-project className={`mt-5 flex max-w-full items-start gap-1.5 text-sm ${LINK}`}>
          <ExternalLink className="mt-0.5 size-3.5 shrink-0" aria-hidden />
          <span className="min-w-0 [overflow-wrap:anywhere]">Open in {memberName}&rsquo;s Feature map</span>
        </a>
      ) : (
        <p className="mt-5 text-xs text-muted-foreground [overflow-wrap:anywhere]" data-open-in-project-gap>
          A link by {memberName}&rsquo;s Project id does not open its checkout on this machine (another checkout holds the
          same id), so it is not linked from here. Its Projects screen says which checkout the id opens.
        </p>
      )}
    </article>
  );
}

/** Each panel's heading id: the panel is named by it, and a new selection focuses it. */
const PANEL_TITLE = {
  feature: "workspace-map-feature",
  connection: "workspace-map-connection",
  external: "workspace-map-external",
} as const;

const PANEL = "min-w-0 rounded-xl border border-t-2 border-border border-t-primary bg-card px-4 py-4 shadow-sm sm:px-5";

/** What a Connection's evidence reads now, in a sentence: drift is the code, never the claim. */
const EVIDENCE_STATE: Record<NonNullable<WorkspaceConnection["verdict"]>["state"], string> = {
  fresh: "Fresh: the code it cites is as it was captured.",
  stale: "Stale: code it cites changed since it was captured.",
  broken: "Broken: code it cites no longer resolves.",
  unknown: "Unknown: some of its citations could not be compared.",
  uncaptured: "Not captured: its citations were never captured against a checkout.",
  gap: "Not checked: no member it cites can be read on this machine.",
  none: "It cites no code, so nothing can drift: its note is all there is.",
};

/**
 * The selected Connection (COD-303), in four parts kept apart: what it
 * asserts (its ends, its verb, its note), the code it cites, whether a
 * person reviewed it, and whether that code drifted. Fresh evidence says the
 * code did not change; it never approves the Connection.
 */
function ConnectionDetail({
  workspace,
  reading,
  selected,
  up,
  actions,
}: {
  workspace: string;
  reading: ConnectionReading;
  selected: WorkspaceConnectionSelection;
  up: string;
  actions?: ReactNode;
}) {
  const { connection } = selected;
  const { verdict } = connection;
  const { connectionId, unverified } = connection.connection;
  const folds = reading.folds.filter((fold) => fold.connectionId === connectionId);
  const state = verdict?.state;
  return (
    <article aria-labelledby={PANEL_TITLE.connection} data-selected-connection={connectionId} className={PANEL}>
      <PanelHeader
        kicker={`Connection · ${CONNECTION_VERB_WORDS[connection.connection.verb]}`}
        title={connectionSentence({ ...connection, connection: { ...connection.connection, unverified: undefined }, verdict: undefined })}
        titleId={PANEL_TITLE.connection}
        up={up}
        actions={actions}
      />

      <section aria-labelledby="workspace-connection-assertion" className="mt-3" data-connection-assertion>
        <h3 id="workspace-connection-assertion" className="text-sm font-semibold">
          What it asserts
        </h3>
        {/* A div: the words hold the note as a paragraph of its own. */}
        <div className="mt-1 text-sm">
          <ConnectionWords workspace={workspace} connection={{ ...connection, verdict: undefined }} />
        </div>
        {!isDrawn(connection) && (
          <p className="mt-1 text-xs text-muted-foreground">An end of it is not on this map now, so it is not drawn.</p>
        )}
      </section>

      <section aria-labelledby="workspace-connection-review" className="mt-4" data-connection-review={unverified ? "unverified" : "reviewed"}>
        <h3 id="workspace-connection-review" className="text-sm font-semibold">
          Review
        </h3>
        {unverified ? (
          <p className="mt-1 text-sm">
            Not reviewed. An Agent wrote it through the Live endpoint or the CLI, and no person has approved it: approve
            or reject it under &ldquo;Written by an Agent, not verified&rdquo; below the map.
            {state === "fresh" && (
              <span className="mt-1 block text-xs text-muted-foreground" data-fresh-is-not-approval>
                Its evidence reads Fresh, which says the code it cites is unchanged, not that the Connection is right. It
                is still not approved.
              </span>
            )}
          </p>
        ) : (
          <p className="mt-1 text-sm">Written or approved by a person in this app.</p>
        )}
      </section>

      <section aria-labelledby="workspace-connection-evidence" className="mt-4" data-connection-source>
        <h3 id="workspace-connection-evidence" className="text-sm font-semibold">
          Source evidence
        </h3>
        <ConnectionEvidenceList
          connection={connection.connection}
          {...(verdict && { verdict })}
          memberNames={reading.memberNames}
          only="all"
        />
        {folds.length > 0 && <FoldedCalls workspace={workspace} folds={folds} />}
      </section>

      <section aria-labelledby="workspace-connection-drift" className="mt-4" data-connection-drift-state={state ?? "unchecked"}>
        <h3 id="workspace-connection-drift" className="text-sm font-semibold">
          Drift
        </h3>
        <p className="mt-1 text-sm">{state ? EVIDENCE_STATE[state] : "Not judged on this read."}</p>
        {reading.revision !== null && (
          <div className="mt-1.5">
            <ReverifyConnection workspaceId={workspace} revision={reading.revision} connection={connection} />
          </div>
        )}
      </section>
    </article>
  );
}

/** What each kind of line and box is drawn as, beside its name. A picture of what {@link HowToRead} says in words. */
const LEGEND: { name: string; line?: string; className?: string; box?: string }[] = [
  { name: "Hand-over" },
  { name: "Hand-over between members", line: DASHES.dashed },
  { name: "API call", line: DASHES.dotted },
  { name: "Connection", line: DASHES["dash-dot"], className: "stroke-sky-700 fill-sky-700 dark:stroke-sky-300 dark:fill-sky-300" },
  { name: "External", box: "border-2 border-double border-sky-700/60 dark:border-sky-300/60" },
];

/**
 * The map's key: a sample of each line at a glance, and the whole of how the
 * map reads one click away, so the diagram and not its manual is what a
 * reader lands on.
 */
function HowToRead() {
  return (
    <div className="mt-3">
      <ul aria-hidden className="flex flex-wrap items-center gap-x-5 gap-y-1.5 text-xs text-muted-foreground">
        {LEGEND.map(({ name, line, className, box }) => (
          <li key={name} className="flex items-center gap-1.5">
            {box ? (
              <span className={`inline-block h-3.5 w-6 rounded-sm ${box}`} />
            ) : (
              <svg width="28" height="8" className={className ?? "stroke-muted-foreground fill-muted-foreground"}>
                <path d="M1 4 H21" strokeWidth="1.5" strokeDasharray={line} fill="none" />
                <polygon points="27,4 20,0.5 20,7.5" stroke="none" />
              </svg>
            )}
            {name}
          </li>
        ))}
      </ul>
      <details className="group mt-2 max-w-3xl text-sm">
        <summary
          className={`inline-flex cursor-pointer list-none items-center gap-1 rounded text-xs font-medium text-muted-foreground hover:text-foreground [&::-webkit-details-marker]:hidden ${FOCUS}`}
        >
          <ChevronRight className="size-3.5 transition-transform group-open:rotate-90" aria-hidden />
          How to read this map
        </summary>
        <ul className="mt-2 list-disc space-y-1.5 pl-5 leading-6 text-muted-foreground">
          <li>A solid or dashed arrow is a hand-over from one Feature to the next, dashed when it crosses members.</li>
          <li>
            A dotted arrow is an API call, from the Feature whose files make the request to the Feature whose files
            serve it. A request that an approved &ldquo;calls&rdquo; Connection cites, unchanged since, is drawn as that
            Connection, its label counting the requests; the raw arrows are one switch away.
          </li>
          <li>
            A box outside every member is an External, a system the members work with. A dash-dot arrow labelled with a
            verb is a Connection, what the system does between them; its label says &ldquo;changed&rdquo; or
            &ldquo;broken&rdquo; when code it cites in a member changed or went away. Pick its label to read it beside
            the map.
          </li>
          <li>Each kind of line can be left off the map without changing anything stored.</li>
          <li>
            Features are not changed here: a Feature opens in its own project to change its map. The Externals and
            Connections are this Workspace&rsquo;s, and are added and changed below the map.
          </li>
        </ul>
      </details>
    </div>
  );
}

/**
 * A **Workspace**'s Feature map: every member's Features on one diagram, with
 * every hand-over and API call between two of them, and the selected Feature
 * under it.
 * Each selection is a link, so Back, a reload and a shared URL land on the
 * same place. It changes nothing: a Feature opens in its own project, where
 * its member's map is changed.
 */
export function WorkspaceFeatureMap({
  workspace,
  view,
  move,
  subjectActions,
}: {
  workspace: Workspace;
  view: WorkspaceMapView;
  /** What a move of the members' own cross-member Hand-overs into this Workspace would change; absent where it was not read. */
  move?: HandOverMovePlan;
  /**
   * What to offer about the selected Feature, Connection or External, in its
   * panel's head beside Close. The extension point for an action such as
   * COD-305's "Ask about this"; nothing is offered without it.
   */
  subjectActions?: (subject: MapSubject) => ReactNode;
}) {
  const { selection, externalSelection, connectionSelection, state } = view;
  const up = workspaceMapUrl(workspace.id);
  const frames = view.laid.flow.frames.filter((frame) => frame.projectId !== null);
  // Every Feature on the map, in each member's order, is an end a Connection can name.
  const features: FeatureChoice[] = frames.flatMap((frame) =>
    [...frame.features, ...frame.alone].map((box) => ({
      projectId: box.projectId,
      featureId: box.featureId,
      name: box.name,
      memberName: frame.name,
    })),
  );
  const members: MemberChoice[] = frames.map((frame) => ({ projectId: frame.projectId!, name: frame.name }));
  const reading: ConnectionReading = {
    workspace: workspace.id,
    memberNames: new Map(members.map((member) => [member.projectId, member.name])),
    revision: state.status === "ok" ? state.revision : null,
    folds: view.folds,
  };
  // A refresh after a write hands down the file as it is now, and starts each editor from it.
  const revisionKey = state.status === "ok" ? state.revision : state.status;
  // What is selected, as focus follows it: one key per selection, null for none.
  const [subjectKey, headingId] = selection
    ? [`feature:${selection.projectId}/${selection.feature.featureId}`, PANEL_TITLE.feature]
    : connectionSelection
      ? [`connection:${connectionSelection.connection.connection.connectionId}`, PANEL_TITLE.connection]
      : externalSelection
        ? [`external:${externalSelection.external.key}`, PANEL_TITLE.external]
        : [null, null];
  return (
    <div
      role="region"
      aria-label="Workspace Feature map"
      tabIndex={0}
      className="min-h-0 flex-1 overflow-y-auto outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
    >
      <div className="mx-auto w-full max-w-[99rem] px-5 pb-24 pt-8 sm:px-8">
        <Crumbs workspace={workspace} view={view} />
        <h1 className="flex items-center gap-2.5 text-3xl font-semibold tracking-tight">
          <MapIcon className="size-5 shrink-0 text-muted-foreground" aria-hidden />
          {/* A Workspace name may be one unbroken word of 80 characters: it breaks rather than widen the page. */}
          <span className="min-w-0 [overflow-wrap:anywhere]">{workspace.name}: Feature map</span>
        </h1>
        <p className="mt-2 max-w-3xl text-sm leading-6 text-muted-foreground">
          Every member&rsquo;s Features on one map, read from each member&rsquo;s own Feature map and code. Pick a Feature
          or an External to light every path through it.
        </p>
        <HowToRead />

        <MapSelectionFocus subjectKey={subjectKey} headingId={headingId} up={up} />
        {view.missing && (
          <p role="status" className="mt-4 rounded-lg border border-border bg-muted/40 px-3 py-2 text-sm" data-missing-place>
            {view.missing} Nothing is selected.
          </p>
        )}

        <div className="mt-6">
          <OverviewDiagram
            workspace={workspace.id}
            view={view}
            reading={reading}
            detail={
              selection ? (
                <MapDetailPanel labelledBy={PANEL_TITLE.feature}>
                  <SelectionDetail
                    workspace={workspace.id}
                    reading={reading}
                    selection={selection}
                    up={up}
                    selectionUrl={view.selectionUrl}
                    actions={subjectActions?.({
                      kind: "feature",
                      projectId: selection.projectId,
                      featureId: selection.feature.featureId,
                      name: selection.feature.name,
                      memberName: selection.memberName,
                    })}
                  />
                </MapDetailPanel>
              ) : connectionSelection ? (
                <MapDetailPanel labelledBy={PANEL_TITLE.connection}>
                  <ConnectionDetail
                    workspace={workspace.id}
                    reading={reading}
                    selected={connectionSelection}
                    up={up}
                    actions={subjectActions?.({
                      kind: "connection",
                      connectionId: connectionSelection.connection.connection.connectionId,
                      sentence: connectionSentence(connectionSelection.connection),
                      features: [connectionSelection.connection.connection.from, connectionSelection.connection.connection.to].flatMap(
                        (end) => (end.kind === "feature" ? [{ projectId: end.projectId, featureId: end.featureId }] : []),
                      ),
                    })}
                  />
                </MapDetailPanel>
              ) : externalSelection ? (
                <MapDetailPanel labelledBy={PANEL_TITLE.external}>
                  <ExternalDetail
                    reading={reading}
                    selected={externalSelection}
                    up={up}
                    actions={subjectActions?.({
                      kind: "external",
                      key: externalSelection.external.key,
                      name: externalSelection.external.name,
                    })}
                  />
                </MapDetailPanel>
              ) : null
            }
            externals={
              <>
                {move && <WorkspaceHandOverMove workspaceId={workspace.id} plan={move} />}
                <WorkspaceReview
                  key={`review:${revisionKey}`}
                  workspaceId={workspace.id}
                  state={state}
                  connections={view.connections}
                  handOvers={view.storedHandOvers}
                  members={members}
                />
                {/* Keyed by Workspace, not by revision: another Workspace starts it afresh, and an approval's refresh must not. */}
                <WorkspaceRelationshipDiscovery key={`discovery:${workspace.id}`} workspaceId={workspace.id} state={state} />
                <WorkspaceLinking key={`linking:${workspace.id}`} workspaceId={workspace.id} state={state} />
                <WorkspaceExternals key={revisionKey} workspaceId={workspace.id} state={state} connections={view.connections} />
                <WorkspaceConnections
                  key={`connections:${revisionKey}`}
                  workspaceId={workspace.id}
                  state={state}
                  connections={view.connections}
                  features={features}
                  members={members}
                />
              </>
            }
          />
        </div>
      </div>
    </div>
  );
}
