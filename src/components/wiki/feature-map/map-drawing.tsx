import type { FeatureRelationKind } from "@/lib/wiki/feature-map/relations";

/*
 * How the Feature map shows a relation without a line: on the cards of the
 * related Features, by a border of the relation's kind and a tag above the
 * card, and always in words as well. The cards are a grid that reflows to
 * the room the map has; `@container` below is the element whose width every
 * container query of the view reads, so the grid follows the view and not
 * the window.
 */

/** The element whose width the grid's columns follow. Every `@lg`, `@3xl` and `@4xl` of the view reads it. */
export const MAP_CONTAINER = "@container";

/** What a relation of each kind is, as a reader is told it inside a sentence. */
export const KIND_WORDS: Record<FeatureRelationKind, string> = {
  "state-chart": "same State chart",
  "hand-over": "hand-over",
  page: "same Page",
  "source-file": "same source file",
};

/** The tag a related card carries, and the heading its kind is grouped under. */
export const KIND_TAG: Record<FeatureRelationKind, string> = {
  "state-chart": "Same State chart",
  "hand-over": "Hand-over",
  page: "Same Page",
  "source-file": "Same source file",
};

/** What each kind means, in everyday words. */
export const KIND_NOTE: Record<FeatureRelationKind, string> = {
  "state-chart": "steps of one task",
  "hand-over": "the user goes on from one to the other",
  page: "one Page explains both",
  "source-file": "the same code backs both",
};

/** The tag a Feature carries while a tie it shares is pointed at. */
export const TIE_TAG: Record<FeatureRelationKind, string> = {
  "state-chart": "Links this State chart",
  "hand-over": "Joined by this hand-over",
  page: "Links this Page",
  "source-file": "Cites this file",
};

/**
 * A card that can light up as related. The view sets `data-lit` and
 * `data-relation-kind` for the selected Feature's relations; the relation
 * preview sets `data-preview` and `data-preview-kind` under the pointer, its
 * own attributes so it never undoes what React rendered. One look serves
 * both. Inside a `group/grid` that previews, every card that is not lit
 * steps back: it loses its ground, its shadow and its border, and its words
 * turn muted. Never by opacity: a faded card is still a link, and its words
 * must keep the contrast of muted text on the page (WCAG 1.4.3).
 */
export const LIT_CARD =
  "transition-[color,border-color,background-color,box-shadow] duration-150 " +
  "group-data-[previewing]/grid:not-data-[lit]:border-border/50 group-data-[previewing]/grid:not-data-[lit]:bg-transparent " +
  "group-data-[previewing]/grid:not-data-[lit]:text-muted-foreground group-data-[previewing]/grid:not-data-[lit]:shadow-none " +
  "group-data-[preview-active]/grid:not-data-[preview]:border-border/50 group-data-[preview-active]/grid:not-data-[preview]:bg-transparent " +
  "group-data-[preview-active]/grid:not-data-[preview]:text-muted-foreground group-data-[preview-active]/grid:not-data-[preview]:shadow-none " +
  "data-[lit=related]:bg-primary/[0.05] data-[preview=related]:bg-primary/[0.05] " +
  "data-[relation-kind=state-chart]:border-primary/70 data-[preview-kind=state-chart]:border-primary/70 " +
  "data-[relation-kind=state-chart]:bg-primary/[0.08] data-[preview-kind=state-chart]:bg-primary/[0.08] " +
  "data-[relation-kind=hand-over]:border-dotted data-[preview-kind=hand-over]:border-dotted " +
  "data-[relation-kind=hand-over]:border-primary/70 data-[preview-kind=hand-over]:border-primary/70 " +
  "data-[relation-kind=page]:border-foreground/60 data-[preview-kind=page]:border-foreground/60 " +
  "data-[relation-kind=source-file]:border-dashed data-[preview-kind=source-file]:border-dashed " +
  "data-[relation-kind=source-file]:border-foreground/50 data-[preview-kind=source-file]:border-foreground/50 " +
  "data-[preview-kind=domain]:border-primary/50";

/** The tag above a lit card's top edge. Empty and hidden until the card is lit. */
export const LIT_TAG =
  "absolute -top-2.5 left-2 z-10 rounded-full border border-border bg-background px-1.5 py-px text-[11px] font-medium leading-tight text-foreground shadow-sm";

/** The border each kind is drawn with, for a sample in the legend or a heading. */
const SAMPLE: Record<FeatureRelationKind, string> = {
  "state-chart": "border-primary/70 bg-primary/10",
  "hand-over": "border-dotted border-primary/70",
  page: "border-foreground/60",
  "source-file": "border-dashed border-foreground/50",
};

/** A small card outline of one kind, for a legend or a heading. */
export function KindSample({ kind }: { kind: FeatureRelationKind }) {
  return <span aria-hidden className={`inline-block h-3 w-5 shrink-0 rounded-[3px] border ${SAMPLE[kind]}`} />;
}
