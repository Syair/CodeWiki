"use client";

import { BatchProgressView } from "./BatchProgressView";
import type { OutlineStateSnapshot } from "./types";
import type { Agent } from "../use-agents";

/**
 * The summary state is the same two-pane shell as the batch progress view —
 * Variant A from the batch-shell prototype is one component that handles
 * both running and terminal states. SummaryView exists as a named export so
 * future divergence (e.g. a denser layout when there's nothing to watch
 * stream) doesn't churn callers; for v1 it delegates.
 */
export function SummaryView(props: {
  state: OutlineStateSnapshot;
  agent: Agent | null;
  onCancel: () => Promise<void>;
  onRetry: (pageId: string) => Promise<void>;
}) {
  return <BatchProgressView {...props} />;
}
