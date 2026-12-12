"use client";

import { createContext, useContext } from "react";

/** Opens a project-relative Feature map URL in place; false when it is not one the view can open. */
export type MapGo = (wikiUrl: string) => boolean;

/** Provided by feature-map-navigator.tsx; its own file, so the parts that use it need not import the navigator. */
export const MapGoContext = createContext<MapGo | null>(null);

/** The open-in-place navigation, for a part of the map that moves by script (Escape). Null outside the navigator. */
export function useMapGo(): MapGo | null {
  return useContext(MapGoContext);
}
