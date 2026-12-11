"use client";

import { useState } from "react";
import { X } from "lucide-react";
import { domainNodeId, type AppFlow, type DomainArrow, type HandOverPair } from "@/lib/wiki/feature-map/flow";
import { featureMapWikiUrl, featureWikiUrl } from "@/lib/wiki/placement/reader-url";
import type { LaidOut } from "@/lib/wiki/reader/feature-map-flow";
import { Link } from "@/components/wiki/project-link";
import { LINK } from "./feature-detail";
import { transitionName } from "./feature-dom-id";
import { BOX_EMPHASIS, FlowCanvas, placed, type FlowEmphasis } from "./flow-canvas";
import { plural } from "./plural";

const ARROW_PANEL_ID = "hand-over-arrow";

/** One hand-over as a reader says it. */
export function handOverSentence(pair: HandOverPair): string {
  return `${pair.from.name} goes on to ${pair.to.name}`;
}

/** One hand-over as a sentence whose two Features each open their level. */
export function HandOverWords({ pair }: { pair: HandOverPair }) {
  return (
    <>
      Done with{" "}
      <Link href={featureWikiUrl(pair.from)} className={LINK}>
        {pair.from.name}
      </Link>
      , the user goes on to{" "}
      <Link href={featureWikiUrl(pair.to)} className={LINK}>
        {pair.to.name}
      </Link>
      .
    </>
  );
}

/**
 * The first level of the Feature map: each top-level Feature domain as a
 * box, and the hand-overs that cross from one to another as arrows. An
 * arrow stands for every hand-over one way between two boxes; its label
 * names the first Feature it leads to and how many more it carries, and a
 * click on it lists each as a sentence. A box opens its Feature domain.
 */
export function AppFlowDiagram({ laid }: { laid: LaidOut<AppFlow> }) {
  const { flow, layout, labels } = laid;
  const [openArrow, setOpenArrow] = useState<string | null>(null);
  const names = new Map(flow.domains.map((domain) => [domain.key as string, domain.name]));
  const open: DomainArrow | null = flow.arrows.find((arrow) => arrow.id === openArrow) ?? null;
  const emphasis = (arrow: DomainArrow): FlowEmphasis =>
    open === null ? "plain" : arrow.id === open.id ? "lit" : "faded";
  const boxEmphasis = (key: string): FlowEmphasis =>
    open === null ? "plain" : key === open.from || key === open.to ? "lit" : "faded";

  return (
    <div>
      <FlowCanvas
        layout={layout}
        label="Feature domains, and the hand-overs between them"
        arrows={flow.arrows.map((arrow) => ({
          id: arrow.id,
          emphasis: emphasis(arrow),
          data: { "data-from-domain": arrow.from, "data-to-domain": arrow.to },
        }))}
      >
        <ol aria-label="Feature domains">
          {flow.domains.map((domain) => {
            const box = layout.boxes[domainNodeId(domain.key)];
            if (!box) return null;
            return (
              <li key={domain.key} style={placed(box)}>
                <Link
                  href={featureMapWikiUrl({ domain: domain.key })}
                  scroll={false}
                  data-domain-key={domain.key}
                  data-has-state-chart={domain.withStateChart > 0 ? "" : undefined}
                  style={{ viewTransitionName: transitionName("domain", domain.key) }}
                  className={`flex h-full flex-col justify-center rounded-lg border px-3 text-center shadow-sm transition-[border-color,box-shadow] motion-reduce:transition-none hover:border-foreground/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${BOX_EMPHASIS[boxEmphasis(domain.key)]}`}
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
        {flow.arrows.map((arrow) => {
          const rect = layout.arrows[arrow.id]?.label;
          if (!rect) return null;
          const isOpen = arrow.id === openArrow;
          return (
            <button
              key={arrow.id}
              type="button"
              style={placed(rect)}
              aria-expanded={isOpen}
              aria-controls={isOpen ? ARROW_PANEL_ID : undefined}
              // The arrow's sentences, so a screen reader hears what the line shows.
              aria-label={arrow.handOvers.map(handOverSentence).join("; ")}
              data-arrow-label={arrow.id}
              onClick={() => setOpenArrow(isOpen ? null : arrow.id)}
              className={`truncate rounded border px-1 text-left text-[11px] leading-4 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                isOpen
                  ? "border-primary bg-primary/10 text-foreground"
                  : "border-transparent bg-background/90 text-muted-foreground hover:border-border hover:text-foreground"
              }`}
            >
              {labels[arrow.id]}
            </button>
          );
        })}
      </FlowCanvas>

      {open && (
        <section
          id={ARROW_PANEL_ID}
          aria-label={`Hand-overs from ${names.get(open.from)} to ${names.get(open.to)}`}
          className="mt-3 rounded-lg border border-border bg-card px-4 py-3"
        >
          <div className="flex items-start justify-between gap-3">
            <p className="text-sm font-semibold">
              From {names.get(open.from)} to {names.get(open.to)}: {plural(open.handOvers.length, "hand-over")}
            </p>
            <button
              type="button"
              onClick={() => setOpenArrow(null)}
              className="inline-flex shrink-0 items-center gap-1 rounded-md border border-border px-2 py-0.5 text-xs text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <X className="size-3.5" aria-hidden />
              Close
            </button>
          </div>
          <ul className="mt-2 space-y-1 text-sm" data-arrow-hand-overs>
            {open.handOvers.map((pair, index) => (
              <li key={index}>
                <HandOverWords pair={pair} />
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}
