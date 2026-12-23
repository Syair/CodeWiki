"use client";

import { useState } from "react";
import { Waypoints, X } from "lucide-react";
import { featureNodeId, type FeatureBox } from "@/lib/wiki/feature-map/flow";
import { aloneNodeId, frameNodeId, pathThrough, type OverviewFlow, type OverviewFrame } from "@/lib/wiki/feature-map/overview";
import type { FailedBinding } from "@/lib/wiki/map-integrator/binding-store";
import { featureMapWikiUrl, overviewFeatureWikiUrl } from "@/lib/wiki/placement/reader-url";
import type { Rect } from "@/lib/util/flow-layout";
import type { LaidOut } from "@/lib/wiki/reader/feature-map-flow";
import type { FeatureView } from "@/lib/wiki/reader/feature-view-model";
import { Link } from "@/components/wiki/project-link";
import { handOverSentence } from "./app-flow";
import { LINK } from "./feature-detail";
import { PANEL_ID, PANEL_TITLE_ID } from "./feature-dom-id";
import { FeatureFlowDetail } from "./feature-flow-detail";
import { BOX_EMPHASIS, FLOW_COLUMNS, FLOW_PANE, FlowCanvas, placed, placedFrame, type FlowEmphasis } from "./flow-canvas";
import { plural } from "./plural";

const FOCUS = "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";
const ALONE_PANEL_ID = "overview-alone";

/** `rect` placed inside the frame at `origin`. */
const inside = (rect: Rect, origin: Rect): Rect => ({ ...rect, x: rect.x - origin.x, y: rect.y - origin.y });

function FeatureNode({ feature, emphasis, selected }: { feature: FeatureBox; emphasis: FlowEmphasis; selected: boolean }) {
  return (
    <Link
      href={overviewFeatureWikiUrl(feature)}
      scroll={false}
      data-feature-id={feature.featureId}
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
 * The Feature map's overview: every Feature that has a hand-over, framed by
 * its Feature domain, with every hand-over drawn. Each Feature domain's
 * Features with no hand-over are one "+N" box in its frame, which lists them
 * on a click. A selected Feature lights the whole path through it, what it
 * leads to and what leads to it at any distance, fades the rest, and is read
 * in the same panel as on its Feature domain's level.
 *
 * A form of the map beside the levels and the list (`?view=overview`): a
 * Feature selected here keeps the overview around it.
 */
export function OverviewFlowView({
  laid,
  selected,
  failedBindings,
}: {
  laid: LaidOut<OverviewFlow>;
  selected: FeatureView | null;
  failedBindings: readonly FailedBinding[];
}) {
  const { flow, layout } = laid;
  const [openFrame, setOpenFrame] = useState<string | null>(null);
  const selectedId = selected?.feature.featureId ?? null;
  const path = selectedId ? pathThrough(flow, selectedId) : null;
  const boxEmphasis = (id: string): FlowEmphasis => (path === null ? "plain" : path.boxes.has(id) ? "lit" : "faded");
  const shown: OverviewFrame | null = flow.frames.find((frame) => frame.key === openFrame) ?? null;
  const handOvers = flow.arrows.map((arrow) => arrow.handOver);
  const drawn = flow.frames.reduce((total, frame) => total + frame.features.length, 0);

  return (
    <section
      id={PANEL_ID}
      aria-labelledby={PANEL_TITLE_ID}
      data-overview
      className="@container"
    >
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <h2 id={PANEL_TITLE_ID} tabIndex={-1} className="text-lg font-semibold tracking-tight outline-none">
          Every hand-over path
        </h2>
        <span className="text-xs tabular-nums text-muted-foreground">
          {plural(drawn, "Feature")} with a hand-over · {plural(handOvers.length, "hand-over")}
        </span>
      </div>

      <div className={`mt-3 grid items-start gap-4 ${selected ? FLOW_COLUMNS : ""}`}>
        <div className={FLOW_PANE}>
          <FlowCanvas
            selectable
            layout={layout}
            label="Every hand-over of the map, by Feature domain"
            arrows={flow.arrows.map((arrow) => ({
              id: arrow.id,
              emphasis: path === null ? "plain" : path.arrows.has(arrow.id) ? "lit" : "faded",
              data: { "data-hand-over-from": arrow.from, "data-hand-over-to": arrow.to },
            }))}
          >
            <ul aria-label="Feature domains">
              {flow.frames.map((frame) => {
                const rect = layout.boxes[frameNodeId(frame.key)];
                if (!rect) return null;
                const alone = layout.boxes[aloneNodeId(frame.key)];
                const holdsSelected = frame.alone.some((feature) => feature.featureId === selectedId);
                const isOpen = openFrame === frame.key;
                return (
                  <li
                    key={frame.key}
                    data-frame={frame.key}
                    style={placedFrame(rect)}
                    className="rounded-xl border border-border bg-background/70"
                  >
                    <Link
                      href={featureMapWikiUrl({ domain: frame.key })}
                      scroll={false}
                      className={`absolute left-3 top-1.5 truncate rounded text-xs font-semibold text-foreground/85 hover:text-primary ${FOCUS}`}
                      style={{ maxWidth: rect.width - 24 }}
                    >
                      {frame.name}
                    </Link>
                    <ul aria-label={`Features of ${frame.name} that hand over`}>
                      {frame.features.map((feature) => {
                        const box = layout.boxes[featureNodeId(feature.featureId)];
                        if (!box) return null;
                        return (
                          <li key={feature.featureId} style={placed(inside(box, rect))}>
                            <FeatureNode
                              feature={feature}
                              emphasis={boxEmphasis(featureNodeId(feature.featureId))}
                              selected={feature.featureId === selectedId}
                            />
                          </li>
                        );
                      })}
                    </ul>
                    {alone && (
                      <button
                        type="button"
                        style={placed(inside(alone, rect))}
                        aria-expanded={isOpen}
                        aria-controls={isOpen ? ALONE_PANEL_ID : undefined}
                        data-alone-box={frame.key}
                        data-alone-features={isOpen ? undefined : frame.alone.map((item) => item.featureId).join(" ")}
                        onClick={() => setOpenFrame(isOpen ? null : frame.key)}
                        className={`scroll-m-2 rounded-lg border border-dashed px-2 text-center text-[13px] ${FOCUS} ${
                          holdsSelected
                            ? BOX_EMPHASIS.selected
                            : isOpen
                              ? "border-primary bg-primary/10"
                              : path
                                ? "border-border/50 text-muted-foreground"
                                : "border-muted-foreground/60 bg-card hover:border-foreground/50"
                        }`}
                      >
                        <span className="font-medium">+{frame.alone.length}</span>{" "}
                        <span className="text-xs text-muted-foreground">with no hand-over</span>
                      </button>
                    )}
                  </li>
                );
              })}
            </ul>
          </FlowCanvas>

          <ul aria-label="Hand-overs of the map" className="sr-only">
            {handOvers.map((pair, index) => (
              <li key={index}>{handOverSentence(pair)}</li>
            ))}
          </ul>

          {shown && (
            <section
              id={ALONE_PANEL_ID}
              aria-label={`Features of ${shown.name} with no hand-over`}
              className="mt-3 rounded-lg border border-border bg-card px-4 py-3"
            >
              <div className="flex items-start justify-between gap-3">
                <p className="text-sm font-semibold">
                  {shown.name}: {plural(shown.alone.length, "Feature")} with no hand-over
                </p>
                <button
                  type="button"
                  onClick={() => setOpenFrame(null)}
                  className={`inline-flex shrink-0 items-center gap-1 rounded-md border border-border px-2 py-0.5 text-xs text-muted-foreground hover:text-foreground ${FOCUS}`}
                >
                  <X className="size-3.5" aria-hidden />
                  Close
                </button>
              </div>
              <ul className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-sm" data-alone-list>
                {shown.alone.map((feature) => (
                  <li key={feature.featureId}>
                    <Link
                      href={overviewFeatureWikiUrl(feature)}
                      scroll={false}
                      data-feature-id={feature.featureId}
                      aria-current={feature.featureId === selectedId ? "true" : undefined}
                      className={LINK}
                    >
                      {feature.name}
                    </Link>
                  </li>
                ))}
              </ul>
            </section>
          )}
        </div>

        {selected && (
          <FeatureFlowDetail
            key={selected.feature.featureId}
            view={selected}
            failedBindings={failedBindings}
            up={featureMapWikiUrl({ overview: true })}
            hrefOf={overviewFeatureWikiUrl}
          />
        )}
      </div>
    </section>
  );
}
