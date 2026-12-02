import { ArrowRightLeft, ChevronRight, ExternalLink, Map as MapIcon, X } from "lucide-react";
import { featureUrl } from "@/lib/wiki/placement/reader-url";
import { workspaceMapWikiUrl } from "@/lib/wiki/workspace/map-url";
// Types only: the map is read on the server, and its module reads the members' checkouts.
import type { WorkspaceMapView } from "@/lib/wiki/workspace/workspace-map-read";
import type {
  HandOverGap,
  WorkspaceArrow,
  WorkspaceDomainLevel,
  WorkspaceFeature,
  WorkspaceHandOver,
  WorkspaceLevel,
  WorkspaceSelection,
} from "@/lib/wiki/workspace/workspace-map";
import type { LaidOut } from "@/lib/wiki/reader/feature-map-flow";
import { Link } from "@/components/wiki/project-link";
import { LINK } from "@/components/wiki/feature-map/feature-detail";
import { BOX_EMPHASIS, FlowCanvas, placed, type FlowEmphasis } from "@/components/wiki/feature-map/flow-canvas";
import { plural } from "@/components/wiki/feature-map/plural";

const FOCUS = "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";
const KICKER = "text-[11px] font-semibold uppercase tracking-wider text-muted-foreground";
const CHIP =
  "ml-1.5 rounded border border-amber-600/50 px-1 text-[11px] font-medium text-amber-800 dark:border-amber-400/50 dark:text-amber-300";
const BOX = `flex h-full flex-col justify-center rounded-lg border px-3 text-center shadow-sm transition-colors hover:border-foreground/50 ${FOCUS}`;

type Workspace = { id: string; name: string };

/** A Feature's place on the map: its own Feature domain open, the Feature selected. */
const selectUrl = (workspace: string, feature: WorkspaceFeature) =>
  workspaceMapWikiUrl(workspace, { member: feature.projectId, feature: feature.featureId });

/** One hand-over as a reader says it, naming the members only when it crosses two. */
export function handOverSentence(handOver: WorkspaceHandOver): string {
  const { from, to } = handOver;
  const across = from.projectId !== to.projectId;
  const where = (feature: WorkspaceFeature) => (across ? ` in ${feature.memberName}` : "");
  return `Done with ${from.name}${where(from)}, the user goes on to ${to.name}${where(to)}.${handOver.unverified ? " Not verified." : ""}`;
}

/** A Feature named in a sentence: a link to its place on the map, with its member when that is another one. */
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

/** The levels above the one being read, each a link to its level, then the one being read. */
function Crumbs({ workspace, view }: { workspace: Workspace; view: WorkspaceMapView }) {
  const trail: { name: string; href: string | null }[] = [
    { name: workspace.name, href: `/wiki/workspace?w=${encodeURIComponent(workspace.id)}` },
    { name: "Feature map", href: workspaceMapWikiUrl(workspace.id) },
  ];
  if (view.level === "domain") {
    const { projectId, key, name, memberName } = view.laid.flow;
    trail.push({ name: memberName, href: null });
    trail.push({ name, href: view.selection ? workspaceMapWikiUrl(workspace.id, { member: projectId, domain: key }) : null });
    if (view.selection) trail.push({ name: view.selection.feature.name, href: null });
  }
  // The last crumb is where the reader stands: never a link.
  trail[trail.length - 1]!.href = null;
  return (
    <nav aria-label="Levels of the Workspace map" className="mb-4 text-sm">
      <ol className="flex flex-wrap items-center gap-x-1.5 gap-y-1">
        {trail.map((crumb, index) => (
          <li key={index} className="flex items-center gap-1.5">
            {index > 0 && <ChevronRight className="size-3.5 text-muted-foreground" aria-hidden />}
            {crumb.href ? (
              <Link href={crumb.href} scroll={false} className={`rounded text-muted-foreground underline decoration-border underline-offset-2 hover:text-foreground ${FOCUS}`}>
                {crumb.name}
              </Link>
            ) : (
              <span aria-current={index === trail.length - 1 ? "location" : undefined} className="font-medium">
                {crumb.name}
              </span>
            )}
          </li>
        ))}
      </ol>
    </nav>
  );
}

/** The first level: each member a frame of its top-level Feature domains, and the hand-overs between them. */
function WorkspaceLevelDiagram({
  workspace,
  laid,
  gaps,
}: {
  workspace: string;
  laid: LaidOut<WorkspaceLevel>;
  gaps: readonly HandOverGap[];
}) {
  const { flow, layout } = laid;
  const across = flow.arrows.filter((arrow) => arrow.acrossMembers);
  const within = flow.arrows.filter((arrow) => !arrow.acrossMembers);
  return (
    <>
      <FlowCanvas
        layout={layout}
        label="The members of the workspace, their Feature domains, and the hand-overs between them"
        arrows={flow.arrows.map((arrow) => ({
          id: arrow.id,
          emphasis: "plain",
          line: arrow.acrossMembers ? "dashed" : undefined,
          data: { "data-across-members": arrow.acrossMembers ? "true" : "false" },
        }))}
      >
        <ul aria-label="Members">
          {flow.frames.map((frame) => {
            const at = layout.boxes[`frame:${frame.identity}`];
            if (!at) return null;
            const note = layout.boxes[`note:${frame.identity}`];
            return (
              <li key={frame.identity} data-member-frame={frame.name} aria-label={frame.name}>
                <div
                  style={placed(at)}
                  className={`rounded-xl border ${frame.projectId ? "border-border bg-muted/30" : "border-dashed border-border"}`}
                >
                  <p className="truncate px-2 pt-1 text-xs font-semibold leading-5">{frame.name}</p>
                </div>
                {note && (
                  <p style={placed(note)} data-member-note className="flex items-center px-2.5 text-xs leading-4 text-muted-foreground">
                    {frame.note}
                  </p>
                )}
                {frame.domains.length > 0 && (
                  <ol aria-label={`Feature domains of ${frame.name}`}>
                    {frame.domains.map((domain) => {
                      const box = layout.boxes[domain.id];
                      if (!box) return null;
                      return (
                        <li key={domain.id} style={placed(box)}>
                          <Link
                            href={workspaceMapWikiUrl(workspace, { member: domain.projectId, domain: domain.key })}
                            scroll={false}
                            data-domain-box={domain.name}
                            className={`${BOX} ${BOX_EMPHASIS.plain}`}
                          >
                            <span className="text-sm font-medium leading-5">{domain.name}</span>
                            <span className="mt-0.5 text-xs tabular-nums text-muted-foreground">
                              {plural(domain.features, "Feature")} · {plural(domain.handOversInside, "hand-over")} inside
                            </span>
                          </Link>
                        </li>
                      );
                    })}
                  </ol>
                )}
              </li>
            );
          })}
        </ul>
      </FlowCanvas>

      <section aria-labelledby="workspace-map-across" className="mt-5">
        <h2 id="workspace-map-across" className="flex items-center gap-1.5 text-sm font-semibold">
          <ArrowRightLeft className="size-3.5" aria-hidden />
          Hand-overs between members
        </h2>
        {across.length > 0 ? (
          <ul className="mt-2 space-y-1 text-sm" data-across-hand-overs>
            {across.flatMap((arrow) =>
              arrow.handOvers.map((handOver, index) => (
                <li key={`${arrow.id}:${index}`}>
                  <HandOverWords workspace={workspace} handOver={handOver} />
                </li>
              )),
            )}
          </ul>
        ) : (
          <p className="mt-2 text-sm text-muted-foreground">No member&rsquo;s Feature hands over to another member&rsquo;s.</p>
        )}
      </section>

      {/* What the solid arrows inside a frame show, for a screen reader; each box's level lists its own. */}
      <ul aria-label="Hand-overs inside one member" className="sr-only">
        {within.flatMap((arrow) => arrow.handOvers.map((handOver, index) => <li key={`${arrow.id}:${index}`}>{handOverSentence(handOver)}</li>))}
      </ul>

      {gaps.length > 0 && (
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
      )}
    </>
  );
}

/** What a selection lights: the arrows that touch the selected box, and the boxes at their other ends. */
function lighting(flow: WorkspaceDomainLevel, selected: string | null) {
  if (selected === null) return { arrow: (): FlowEmphasis => "plain", box: (): FlowEmphasis => "plain" };
  const touching = flow.arrows.filter((arrow) => arrow.from === selected || arrow.to === selected);
  const ids = new Set(touching.map((arrow) => arrow.id));
  const ends = new Set(touching.flatMap((arrow) => [arrow.from, arrow.to]));
  return {
    arrow: (arrow: WorkspaceArrow): FlowEmphasis => (ids.has(arrow.id) ? "lit" : "faded"),
    box: (id: string): FlowEmphasis => (ends.has(id) ? "lit" : "faded"),
  };
}

/** The second level: one member's top-level Feature domain as its Features, and the hand-overs that touch them. */
function DomainLevelDiagram({
  workspace,
  laid,
  selection,
}: {
  workspace: string;
  laid: LaidOut<WorkspaceDomainLevel>;
  selection: WorkspaceSelection | null;
}) {
  const { flow, layout, labels } = laid;
  const selected = selection ? `feature:${selection.projectId}/${selection.feature.featureId}` : null;
  const light = lighting(flow, selected);
  return (
    <>
      <FlowCanvas
        layout={layout}
        label={`The Features of ${flow.name}, and the hand-overs that touch them`}
        arrows={flow.arrows.map((arrow) => ({
          id: arrow.id,
          emphasis: light.arrow(arrow),
          line: arrow.acrossMembers ? "dashed" : undefined,
          data: { "data-across-members": arrow.acrossMembers ? "true" : "false" },
        }))}
      >
        <ol aria-label={`Features of ${flow.name}`}>
          {flow.features.map((feature) => {
            const box = layout.boxes[feature.id];
            if (!box) return null;
            const isSelected = feature.id === selected;
            return (
              <li key={feature.id} style={placed(box)}>
                <Link
                  href={
                    isSelected
                      ? workspaceMapWikiUrl(workspace, { member: flow.projectId, domain: flow.key })
                      : workspaceMapWikiUrl(workspace, { member: feature.projectId, feature: feature.featureId })
                  }
                  scroll={false}
                  aria-current={isSelected ? "true" : undefined}
                  data-feature-box={feature.name}
                  className={`${BOX} ${BOX_EMPHASIS[isSelected ? "selected" : light.box(feature.id)]}`}
                >
                  <span className="line-clamp-4 text-sm font-medium leading-[18px]">{feature.name}</span>
                </Link>
              </li>
            );
          })}
        </ol>
        {flow.others.length > 0 && (
          <ul aria-label="Other Feature domains it hands over with">
            {flow.others.map((other) => {
              const box = layout.boxes[other.id];
              if (!box) return null;
              return (
                <li key={other.id} style={placed(box)}>
                  <Link
                    href={workspaceMapWikiUrl(workspace, { member: other.projectId, domain: other.key })}
                    scroll={false}
                    data-edge-box={other.name}
                    className={`${BOX} border-dashed ${BOX_EMPHASIS[light.box(other.id)]}`}
                  >
                    <span className="text-sm font-medium leading-5">{other.name}</span>
                    <span className="mt-0.5 truncate text-xs text-muted-foreground">
                      {other.otherMember ? `in ${other.memberName}` : "Feature domain"}
                    </span>
                  </Link>
                </li>
              );
            })}
          </ul>
        )}
        {flow.arrows.map((arrow) => {
          const rect = layout.arrows[arrow.id]?.label;
          if (!rect || !labels[arrow.id]) return null;
          return (
            <span
              key={arrow.id}
              aria-hidden
              style={placed(rect)}
              data-arrow-label={arrow.id}
              className="truncate rounded bg-background/90 px-1 text-[11px] leading-4 text-muted-foreground"
            >
              {labels[arrow.id]}
            </span>
          );
        })}
      </FlowCanvas>

      <ul aria-label="Hand-overs on this level, in words" className="sr-only">
        {flow.arrows.flatMap((arrow) => arrow.handOvers.map((handOver, index) => <li key={`${arrow.id}:${index}`}>{handOverSentence(handOver)}</li>))}
        {flow.arrows.length === 0 && <li>No Feature here hands over to another, or is reached from one.</li>}
      </ul>

      {flow.alone.length > 0 && (
        <section aria-labelledby="workspace-map-alone" className="mt-4">
          <h2 id="workspace-map-alone" className={KICKER}>
            With no hand-over
          </h2>
          <ul className="mt-1.5 flex flex-wrap gap-x-4 gap-y-1 text-sm">
            {flow.alone.map((feature) => (
              <li key={feature.id}>
                <Link
                  href={workspaceMapWikiUrl(workspace, { member: feature.projectId, feature: feature.featureId })}
                  scroll={false}
                  aria-current={feature.id === selected ? "true" : undefined}
                  className={LINK}
                >
                  {feature.name}
                </Link>
              </li>
            ))}
          </ul>
        </section>
      )}
    </>
  );
}

/** The selected Feature: where its user goes on to and comes from on the whole map, and the way to its own project. */
function SelectionDetail({
  workspace,
  selection,
  up,
}: {
  workspace: string;
  selection: WorkspaceSelection;
  /** The URL that closes it: its Feature domain, open. */
  up: string;
}) {
  const { feature, projectId, memberName, goesTo, reachedFrom } = selection;
  const memberOf = (other: WorkspaceFeature) => other.projectId !== projectId;
  return (
    <article
      aria-labelledby="workspace-map-feature"
      data-selected-feature
      className="min-w-0 rounded-xl border border-foreground/70 bg-card px-4 py-4 shadow-sm sm:px-5"
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className={KICKER}>Feature of {memberName}</p>
          <h2 id="workspace-map-feature" className="mt-0.5 text-lg font-semibold leading-snug tracking-tight">
            {feature.name}
          </h2>
        </div>
        <Link
          href={up}
          scroll={false}
          className={`inline-flex shrink-0 items-center gap-1 rounded-md border border-border px-2 py-0.5 text-xs text-muted-foreground hover:text-foreground ${FOCUS}`}
        >
          <X className="size-3.5" aria-hidden />
          Close
        </Link>
      </div>
      <p className="mt-3 text-[15px] leading-relaxed">{feature.userGoal}</p>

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

      {/* The map is read here and changed nowhere: a change is made in the member's own Feature map. */}
      <a href={featureUrl(projectId, feature)} data-open-in-project className={`mt-5 inline-flex items-center gap-1.5 text-sm ${LINK}`}>
        <ExternalLink className="size-3.5" aria-hidden />
        Open in {memberName}&rsquo;s Feature map
      </a>
    </article>
  );
}

/**
 * A **Workspace**'s Feature map: every member's Features on one map, opened
 * level by level by links, so Back, a reload and a shared URL land on the
 * same place. It changes nothing: a Feature opens in its own project, where
 * its member's map is changed.
 */
export function WorkspaceFeatureMap({ workspace, view }: { workspace: Workspace; view: WorkspaceMapView }) {
  return (
    <div
      role="region"
      aria-label="Workspace Feature map"
      tabIndex={0}
      className="min-h-0 flex-1 overflow-y-auto outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
    >
      <div className="mx-auto w-full max-w-6xl px-5 pb-24 pt-10 sm:px-8">
        <Crumbs workspace={workspace} view={view} />
        <h1 className="flex items-center gap-2 text-2xl font-semibold">
          <MapIcon className="size-5 text-muted-foreground" aria-hidden />
          {view.level === "domain" ? view.laid.flow.name : `${workspace.name}: Feature map`}
        </h1>
        <p className="mt-2 max-w-2xl text-sm leading-6 text-muted-foreground">
          {view.level === "domain"
            ? `A top-level Feature domain of ${view.laid.flow.memberName}. A dashed arrow is a hand-over to or from another member.`
            : "Every member’s Features on one map, read from each member’s own Feature map. A box opens its Feature domain; a dashed arrow is a hand-over between members. Nothing is changed here: a Feature opens in its own project to change its map."}
        </p>

        {view.level === "workspace" && view.missing && (
          <p role="status" className="mt-4 rounded-lg border border-border bg-muted/40 px-3 py-2 text-sm" data-missing-place>
            {view.missing} The first level is open instead.
          </p>
        )}

        <div className="mt-6">
          {view.level === "workspace" ? (
            <WorkspaceLevelDiagram workspace={workspace.id} laid={view.laid} gaps={view.gaps} />
          ) : (
            <div className={view.selection ? "grid gap-5 lg:grid-cols-[minmax(0,1fr)_22rem]" : undefined}>
              <div className="min-w-0">
                <DomainLevelDiagram workspace={workspace.id} laid={view.laid} selection={view.selection} />
              </div>
              {view.selection && (
                <SelectionDetail
                  workspace={workspace.id}
                  selection={view.selection}
                  up={workspaceMapWikiUrl(workspace.id, { member: view.laid.flow.projectId, domain: view.laid.flow.key })}
                />
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
