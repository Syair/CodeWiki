import { Waypoints } from "lucide-react";
import {
  domainNodeId,
  featureNodeId,
  type DomainFlow,
  type FeatureBox,
  type FlowArrow,
} from "@/lib/wiki/feature-map/flow";
import type { FailedBinding } from "@/lib/wiki/map-integrator/binding-store";
import { featureMapWikiUrl, featureWikiUrl } from "@/lib/wiki/placement/reader-url";
import type { LaidOutDomain } from "@/lib/wiki/reader/feature-map-flow";
import type { FeatureView } from "@/lib/wiki/reader/feature-view-model";
import { Link } from "@/components/wiki/project-link";
import { handOverSentence } from "./app-flow";
import { PANEL_ID, PANEL_TITLE_ID } from "./feature-dom-id";
import { FeatureFlowDetail } from "./feature-flow-detail";
import { BOX_EMPHASIS, FLOW_COLUMNS, FLOW_PANE, FlowCanvas, placed, type FlowEmphasis } from "./flow-canvas";
import { plural } from "./plural";

const FOCUS = "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

/** What a selection lights: the arrows that touch the selected box, and the boxes at their other ends. */
function lighting(flow: DomainFlow, selectedId: string | null) {
  if (selectedId === null) return { arrow: (): FlowEmphasis => "plain", box: (): FlowEmphasis => "plain" };
  const node = featureNodeId(selectedId);
  const lit = new Set<string>([node]);
  const litArrows = new Set<string>();
  for (const arrow of flow.arrows) {
    if (arrow.from !== node && arrow.to !== node) continue;
    litArrows.add(arrow.id);
    lit.add(arrow.from).add(arrow.to);
  }
  return {
    arrow: (arrow: FlowArrow): FlowEmphasis => (litArrows.has(arrow.id) ? "lit" : "faded"),
    box: (id: string): FlowEmphasis => (lit.has(id) ? "lit" : "faded"),
  };
}

function FeatureNode({ feature, emphasis, selected }: { feature: FeatureBox; emphasis: FlowEmphasis; selected: boolean }) {
  return (
    <Link
      href={featureWikiUrl(feature)}
      scroll={false}
      data-feature-id={feature.featureId}
      // A fact of the box, apart from its words: a Feature's own name may say "State chart".
      data-links-state-chart={feature.chart === "linked" ? "" : undefined}
      data-emphasis={selected ? "selected" : emphasis}
      aria-current={selected ? "true" : undefined}
      className={`flex h-full scroll-m-2 flex-col justify-center rounded-lg border px-2.5 text-center shadow-sm transition-[border-color,box-shadow] motion-reduce:transition-none hover:border-foreground/50 ${FOCUS} ${BOX_EMPHASIS[selected ? "selected" : emphasis]}`}
    >
      <span className="line-clamp-4 text-[13px] font-medium leading-[18px]">{feature.name}</span>
      {feature.chart !== null && (
        <span className="mt-0.5 inline-flex items-center justify-center gap-1 text-[11px] leading-4 text-muted-foreground">
          <Waypoints className="size-3" aria-hidden />
          {feature.chart === "linked" ? "State chart" : "State chart to write"}
        </span>
      )}
    </Link>
  );
}

/**
 * The second level of the Feature map: one Feature domain as the flow of
 * its hand-overs. Its Features that a hand-over joins are boxes; another
 * Feature domain a hand-over reaches is a dashed box at the edge that opens
 * that domain; its Features with no hand-over are named below. A selected
 * Feature keeps its hand-overs both ways lit, fades the rest, and is read in
 * the panel beside the diagram.
 *
 * Every box is a link with the URL of its stop, and the arrows are a
 * picture of what the list of hand-overs under it says in words.
 */
export function DomainFlowView({
  laid,
  selected,
  up,
  failedBindings,
}: {
  laid: LaidOutDomain;
  /** The Feature the URL names, when it sits in this Feature domain. */
  selected: FeatureView | null;
  /** Where closing that Feature leads; this Feature domain when the reader came from nowhere else. */
  up?: string;
  failedBindings: readonly FailedBinding[];
}) {
  const { flow, layout, labels, boxLabels } = laid;
  const selectedId = selected?.feature.featureId ?? null;
  const light = lighting(flow, selectedId);
  const handOvers = flow.arrows.flatMap((arrow) => arrow.handOvers);
  const total = flow.features.length + flow.alone.length;

  return (
    <section
      id={PANEL_ID}
      aria-labelledby={PANEL_TITLE_ID}
      className="@container"
    >
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <h2 id={PANEL_TITLE_ID} tabIndex={-1} className="text-lg font-semibold tracking-tight outline-none">
          {flow.name}
        </h2>
        <span className="text-xs tabular-nums text-muted-foreground">
          {plural(total, "Feature")} · {plural(handOvers.length, "hand-over")} drawn
        </span>
      </div>

      <div className={`mt-3 grid items-start gap-4 ${selected ? FLOW_COLUMNS : ""}`}>
        {/* A narrow screen reads the list form instead; a selected Feature is still read in its panel. */}
        <div className={FLOW_PANE}>
          {flow.arrows.length > 0 ? (
            <FlowCanvas
              selectable
              layout={layout}
              label={`The hand-overs of ${flow.name}`}
              arrows={flow.arrows.map((arrow) => ({
                id: arrow.id,
                emphasis: light.arrow(arrow),
                data: {
                  "data-hand-over-from": arrow.from,
                  "data-hand-over-to": arrow.to,
                },
              }))}
            >
              <ul aria-label={`Features of ${flow.name} that hand over`}>
                {flow.features.map((feature) => {
                  const box = layout.boxes[featureNodeId(feature.featureId)];
                  if (!box) return null;
                  return (
                    <li key={feature.featureId} style={placed(box)}>
                      <FeatureNode
                        feature={feature}
                        emphasis={light.box(featureNodeId(feature.featureId))}
                        selected={feature.featureId === selectedId}
                      />
                    </li>
                  );
                })}
              </ul>
              <ul aria-label="Other Feature domains a hand-over reaches">
                {flow.others.map((other) => {
                  const id = domainNodeId(other.key);
                  const box = layout.boxes[id];
                  if (!box) return null;
                  const label = flow.arrows.find((arrow) => arrow.id === boxLabels[id]);
                  return (
                    <li key={other.key} style={placed(box)}>
                      <Link
                        href={featureMapWikiUrl({ domain: other.key })}
                        scroll={false}
                        data-domain-key={other.key}
                        data-edge-domain
                        className={`flex h-full flex-col justify-center rounded-lg border border-dashed px-3 text-center hover:border-foreground/60 ${FOCUS} ${
                          light.box(id) === "faded" ? "border-border text-muted-foreground" : light.box(id) === "lit" ? "border-primary/70" : "border-muted-foreground/60"
                        }`}
                      >
                        <span className="text-sm leading-5">{other.name}</span>
                        <span className="text-xs text-muted-foreground">Another Feature domain</span>
                        {label && (
                          <span
                            aria-hidden
                            title={label.handOvers.map(handOverSentence).join("\n")}
                            className="truncate text-[11px] leading-[18px] text-muted-foreground"
                          >
                            {labels[label.id]}
                          </span>
                        )}
                      </Link>
                    </li>
                  );
                })}
              </ul>
              {flow.arrows.map((arrow) => {
                const rect = layout.arrows[arrow.id]?.label;
                if (!rect || !labels[arrow.id]) return null;
                const emphasis = light.arrow(arrow);
                return (
                  <span
                    key={arrow.id}
                    aria-hidden
                    style={placed(rect)}
                    title={arrow.handOvers.map(handOverSentence).join("\n")}
                    className={`truncate rounded bg-canvas px-1 text-[11px] leading-[18px] ${
                      emphasis === "lit" ? "text-foreground" : "text-muted-foreground"
                    }`}
                  >
                    {labels[arrow.id]}
                  </span>
                );
              })}
            </FlowCanvas>
          ) : (
            <p className="text-sm text-muted-foreground">No hand-over joins a Feature of {flow.name} to another Feature.</p>
          )}

          {/* What the arrows show, said: one sentence per hand-over. */}
          {handOvers.length > 0 && (
            <ul aria-label={`Hand-overs of ${flow.name}`} className="sr-only">
              {handOvers.map((pair, index) => (
                <li key={index}>{handOverSentence(pair)}</li>
              ))}
            </ul>
          )}

          {flow.alone.length > 0 && (
            <div className="mt-4">
              <p className="text-xs text-muted-foreground">{plural(flow.alone.length, "Feature")} with no hand-over:</p>
              <ul aria-label={`Features of ${flow.name} with no hand-over`} className="mt-2 flex flex-wrap gap-2">
                {flow.alone.map((feature) => {
                  const isSelected = feature.featureId === selectedId;
                  return (
                    <li key={feature.featureId}>
                      <Link
                        href={featureWikiUrl(feature)}
                        scroll={false}
                        data-feature-id={feature.featureId}
                        data-feature-chip
                        data-links-state-chart={feature.chart === "linked" ? "" : undefined}
                        aria-current={isSelected ? "true" : undefined}
                        className={`inline-flex items-center gap-1 rounded-full border px-3 py-1 text-[13px] hover:border-foreground/50 ${FOCUS} ${
                          isSelected ? BOX_EMPHASIS.selected : selectedId ? "border-border/50 text-muted-foreground" : "border-border"
                        }`}
                      >
                        {feature.chart === "linked" && <Waypoints className="size-3 text-muted-foreground" aria-hidden />}
                        {feature.name}
                      </Link>
                    </li>
                  );
                })}
              </ul>
            </div>
          )}
        </div>

        {selected && (
          <FeatureFlowDetail
            key={selected.feature.featureId}
            view={selected}
            failedBindings={failedBindings}
            up={up ?? featureMapWikiUrl({ domain: flow.key })}
          />
        )}
      </div>
    </section>
  );
}
