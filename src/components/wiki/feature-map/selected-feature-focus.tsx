"use client";

import { useEffect } from "react";
import { featureDomId, featureTitleDomId } from "./feature-dom-id";

/**
 * Brings the Feature a URL selects into view and moves focus to its title.
 * The Feature can sit anywhere on a long map, and a reader who arrives from a
 * Page, from a search result or with the back button must land on it, with
 * the keyboard starting there too. Renders nothing.
 */
export function SelectedFeatureFocus({ featureId }: { featureId: string }) {
  useEffect(() => {
    const row = document.getElementById(featureDomId(featureId));
    if (!row) return;
    row.scrollIntoView({ block: "start" });
    // The scroll above has placed it; focusing must not move the page again.
    document.getElementById(featureTitleDomId(featureId))?.focus({ preventScroll: true });
  }, [featureId]);
  return null;
}
