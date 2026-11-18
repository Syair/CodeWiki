"use client";

import { useEffect } from "react";

/**
 * Brings the element a URL points at into view and moves focus to it: the
 * Feature a Feature map URL selects, the state or transition a State chart
 * URL names. The target can sit anywhere on a long view, and a reader who
 * arrives from a link, from a search result or with the back button must
 * land on it, with the keyboard starting there too. Renders nothing.
 */
export function ScrollToTarget({
  targetId,
  focusId = targetId,
}: {
  /** The DOM id of the element to scroll to. */
  targetId: string;
  /** The DOM id of the element to focus; it needs a `tabIndex`. */
  focusId?: string;
}) {
  useEffect(() => {
    const target = document.getElementById(targetId);
    if (!target) return;
    target.scrollIntoView({ block: "start" });
    // The scroll above has placed it; focusing must not move the view again.
    document.getElementById(focusId)?.focus({ preventScroll: true });
  }, [targetId, focusId]);
  return null;
}
