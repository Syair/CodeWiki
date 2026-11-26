"use client";

import { createContext, useContext } from "react";
import type { FeatureId } from "@/lib/wiki/feature-map/id";

export type FeatureChoice = { featureId: FeatureId; name: string };

/**
 * Every Feature of the map by id and name, for a control that names another
 * Feature, such as the one that takes a retired Feature's place. Read through
 * context for the reason the map verdicts are: each level opens in place.
 */
export const MapFeaturesContext = createContext<readonly FeatureChoice[]>([]);

export function useMapFeatures(): readonly FeatureChoice[] {
  return useContext(MapFeaturesContext);
}
