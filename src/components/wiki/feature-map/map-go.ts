"use client";

import { createContext, useContext } from "react";

/** Opens a project-relative Feature map URL in place; false when it is not one the view can open. */
export type MapGo = (wikiUrl: string) => boolean;

/** Provided by feature-map-navigator.tsx; its own file, so the parts that use it need not import the navigator. */
export const MapGoContext = createContext<MapGo | null>(null);

/**
 * Whether a Feature card moves on its own when the map moves. True only
 * while the move stays inside one open Feature domain (a Feature opening or
 * closing, a hop to another); when the domain itself opens or closes, its
 * cards are part of its panel and unfold or fold with it.
 */
export const FeatureCardsMoveContext = createContext(true);

/** The open-in-place navigation, for a part of the map that moves by script (Escape). Null outside the navigator. */
export function useMapGo(): MapGo | null {
  return useContext(MapGoContext);
}

/**
 * Settles when the map's last move has finished animating. A scroll during
 * the move would carry the moving cards over the app's header, since a View
 * Transition draws them above the page and unclipped by the map's scroll
 * region, so what scrolls on arriving waits for this.
 */
let moved: Promise<void> = Promise.resolve();
/** Whether the move not yet arrived at was animated, so arriving should glide too. */
let glide = false;

export function mapMoveSettled(): Promise<void> {
  return moved;
}

/** True once for an animated move, then false until the next: read when the move arrives. */
export function takeMapMoveGlide(): boolean {
  const was = glide;
  glide = false;
  return was;
}

/** Called by the navigator with each move's View Transition. */
export function settleMapMoveAfter(done: Promise<unknown>): void {
  glide = true;
  // The arrival reads the flag as the move renders, before it finishes; a
  // move that changes no level has no arrival, so its flag must not outlive it.
  moved = done.then(
    () => {
      glide = false;
    },
    () => {
      glide = false;
    },
  );
}
