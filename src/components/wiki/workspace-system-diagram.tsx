"use client";

import { useState } from "react";
import { CircleHelp, X } from "lucide-react";
// Types only: the diagram is read on the server, and its module reads the members' checkouts.
import type {
  SystemArrow,
  SystemDiagram,
  SystemFeature,
  SystemHandOver,
  SystemMember,
} from "@/lib/wiki/workspace/system-diagram";
import { LINK } from "@/components/wiki/feature-map/feature-detail";
import { BOX_EMPHASIS, FlowCanvas, placed, type FlowEmphasis } from "@/components/wiki/feature-map/flow-canvas";
import { plural } from "@/components/wiki/feature-map/plural";

const FOCUS = "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";
const ARROW_PANEL_ID = "workspace-arrow";

/** What a member's box says under its name. */
function standing(member: SystemMember): string {
  if (member.gap) return "cannot be read";
  return member.features === null ? "no Feature map" : plural(member.features, "Feature");
}

/** One hand-over between members as a reader says it. */
function handOverSentence(handOver: SystemHandOver, from: string, to: string): string {
  return `Done with ${handOver.from.name} in ${from}, the user goes on to ${handOver.to.name} in ${to}.`;
}

/** One package a member takes from another, as a reader says it. */
function packageSentence(from: string, to: string, packageName: string): string {
  return `${from} depends on ${packageName}, a package of ${to}.`;
}

/** Every sentence an arrow stands for, so a screen reader hears what the line shows. */
export function arrowSentences(arrow: SystemArrow, names: ReadonlyMap<string, string>): string[] {
  const [from, to] = [names.get(arrow.from)!, names.get(arrow.to)!];
  if (arrow.kind === "hand-over") {
    return arrow.handOvers.map(
      (handOver) => `${handOverSentence(handOver, from, to)}${handOver.unverified ? " Not verified." : ""}`,
    );
  }
  return [...new Set(arrow.evidence.map((entry) => entry.packageName))].map((name) => packageSentence(from, to, name));
}

function FeatureName({ feature }: { feature: SystemFeature }) {
  return feature.url ? (
    <a href={feature.url} className={LINK}>
      {feature.name}
    </a>
  ) : (
    <span className="font-medium">{feature.name}</span>
  );
}

function Evidence({ arrow, names }: { arrow: SystemArrow; names: ReadonlyMap<string, string> }) {
  const [from, to] = [names.get(arrow.from)!, names.get(arrow.to)!];
  if (arrow.kind === "hand-over") {
    return (
      <ul className="mt-2 space-y-1 text-sm" data-arrow-evidence="hand-over">
        {arrow.handOvers.map((handOver, index) => (
          <li key={index}>
            Done with <FeatureName feature={handOver.from} /> in {from}, the user goes on to{" "}
            <FeatureName feature={handOver.to} /> in {to}.
            {handOver.unverified && (
              <span className="ml-1.5 rounded border border-amber-600/50 px-1 text-[11px] font-medium text-amber-800 dark:border-amber-400/50 dark:text-amber-300">
                not verified
              </span>
            )}
          </li>
        ))}
      </ul>
    );
  }
  return (
    <ul className="mt-2 space-y-1 text-sm" data-arrow-evidence="package">
      {arrow.evidence.map((entry, index) => (
        <li key={index}>
          <code className="font-mono text-xs">{entry.manifest}</code>{" "}
          <span className="text-muted-foreground">{entry.field}</span>{" "}
          <code className="font-mono text-xs">
            &quot;{entry.packageName}&quot;: &quot;{entry.range}&quot;
          </code>
        </li>
      ))}
    </ul>
  );
}

/**
 * A **Workspace** as one diagram: each member a box with its name and how
 * many Features its map holds, a dashed arrow for the **Hand-over**s from one
 * member's Features to another's, and a solid arrow for a package one member
 * takes from another. A click on an arrow's label lists its evidence: each
 * hand-over as a sentence, each package dependency as the manifest line that
 * declares it. A member's box opens that member's own Feature map; a member
 * with no Project id, or one that cannot be read, says why it opens nothing.
 * Laid out on the server with the Feature map's layout code, and no **Agent**
 * is asked anything.
 */
export function WorkspaceSystemDiagram({ diagram, titleId }: { diagram: SystemDiagram; titleId: string }) {
  const { members, arrows, layout, labels } = diagram;
  const [openArrow, setOpenArrow] = useState<string | null>(null);
  const names = new Map(members.map((member) => [member.identity, member.name]));
  const open = arrows.find((arrow) => arrow.id === openArrow) ?? null;
  const emphasis = (arrow: SystemArrow): FlowEmphasis =>
    open === null ? "plain" : arrow.id === open.id ? "lit" : "faded";
  const boxEmphasis = (identity: string): FlowEmphasis =>
    open === null ? "plain" : identity === open.from || identity === open.to ? "lit" : "faded";
  const noted = members.filter((member) => member.note !== null);

  return (
    <section aria-labelledby={titleId} data-system-diagram className="mt-8">
      <h2 id={titleId} className="text-base font-semibold">
        How the members relate
      </h2>
      <p className="mt-1 text-xs text-muted-foreground">
        A dashed arrow is a hand-over from one member&rsquo;s Features to another&rsquo;s; a solid arrow is a package
        one member depends on. Pick a label to read its evidence.
      </p>

      <div className="mt-3">
        <FlowCanvas
          layout={layout}
          label="The members of the workspace, and how they relate"
          arrows={arrows.map((arrow) => ({
            id: arrow.id,
            emphasis: emphasis(arrow),
            dashed: arrow.kind === "hand-over",
            data: { "data-arrow-kind": arrow.kind, "data-from-member": arrow.from, "data-to-member": arrow.to },
          }))}
        >
          <ul aria-label="Members">
            {members.map((member) => {
              const box = layout.boxes[member.identity];
              if (!box) return null;
              const words = (
                <>
                  <span className="text-sm font-medium leading-5">{member.name}</span>
                  <span className="mt-0.5 text-xs tabular-nums text-muted-foreground">{standing(member)}</span>
                </>
              );
              const shape = `flex h-full flex-col justify-center rounded-lg border px-3 text-center shadow-sm ${BOX_EMPHASIS[boxEmphasis(member.identity)]}`;
              return (
                <li key={member.identity} style={placed(box)} data-member={member.name}>
                  {member.mapUrl ? (
                    <a
                      href={member.mapUrl}
                      data-member-map
                      className={`${shape} transition-colors hover:border-foreground/50 ${FOCUS}`}
                    >
                      {words}
                    </a>
                  ) : (
                    <div className={`${shape} border-dashed`} data-member-gap={member.gap ? "" : undefined}>
                      {words}
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
          {arrows.map((arrow) => {
            const rect = layout.arrows[arrow.id]?.label;
            if (!rect) return null;
            const isOpen = arrow.id === openArrow;
            const unverified = arrow.kind === "hand-over" && arrow.handOvers.some((handOver) => handOver.unverified);
            return (
              <button
                key={arrow.id}
                type="button"
                style={placed(rect)}
                aria-expanded={isOpen}
                aria-controls={isOpen ? ARROW_PANEL_ID : undefined}
                aria-label={arrowSentences(arrow, names).join(" ")}
                data-arrow-label={arrow.id}
                data-unverified={unverified ? "" : undefined}
                onClick={() => setOpenArrow(isOpen ? null : arrow.id)}
                className={`inline-flex items-center gap-1 truncate rounded border px-1 text-left text-[11px] leading-4 ${FOCUS} ${
                  isOpen
                    ? "border-primary bg-primary/10 text-foreground"
                    : "border-transparent bg-background/90 text-muted-foreground hover:border-border hover:text-foreground"
                }`}
              >
                {unverified && <CircleHelp className="size-3 shrink-0 text-amber-700 dark:text-amber-300" aria-hidden />}
                <span className="truncate">{labels[arrow.id]}</span>
              </button>
            );
          })}
        </FlowCanvas>
      </div>

      <ul aria-label="How the members relate, in words" className="sr-only">
        {arrows.flatMap((arrow) => arrowSentences(arrow, names)).map((sentence, index) => (
          <li key={index}>{sentence}</li>
        ))}
        {arrows.length === 0 && <li>No member hands over to another or depends on another&rsquo;s package.</li>}
      </ul>

      {open && (
        <section
          id={ARROW_PANEL_ID}
          aria-label={`${open.kind === "hand-over" ? "Hand-overs" : "Package dependencies"} from ${names.get(open.from)} to ${names.get(open.to)}`}
          className="mt-3 rounded-lg border border-border bg-card px-4 py-3"
        >
          <div className="flex items-start justify-between gap-3">
            <p className="text-sm font-semibold">
              From {names.get(open.from)} to {names.get(open.to)}:{" "}
              {open.kind === "hand-over"
                ? plural(open.handOvers.length, "hand-over")
                : plural(open.evidence.length, "manifest line")}
            </p>
            <button
              type="button"
              onClick={() => setOpenArrow(null)}
              className={`inline-flex shrink-0 items-center gap-1 rounded-md border border-border px-2 py-0.5 text-xs text-muted-foreground hover:text-foreground ${FOCUS}`}
            >
              <X className="size-3.5" aria-hidden />
              Close
            </button>
          </div>
          <Evidence arrow={open} names={names} />
        </section>
      )}

      {noted.length > 0 && (
        <ul className="mt-3 space-y-1 text-xs text-muted-foreground" data-member-notes>
          {noted.map((member) => (
            <li key={member.identity}>
              <span className="font-medium text-foreground">{member.name}</span>: {member.note}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
