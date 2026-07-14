"use client";

import { Coins } from "lucide-react";
import type { TokenUsage, TokenBucket } from "./types";

/** Compact "12.3k" style formatting for token counts. */
function fmt(n: number): string {
  if (n < 1000) return String(n);
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}k`;
  return `${(n / 1_000_000).toFixed(1)}M`;
}

const bucketTotal = (b: TokenBucket) => b.promptTokens + b.outputTokens;

function tooltip(label: string, b: TokenBucket): string {
  return `${label}: ~${bucketTotal(b).toLocaleString()} tokens (est.)\n  ${b.calls} agent call${b.calls === 1 ? "" : "s"} · ~${b.promptTokens.toLocaleString()} in · ~${b.outputTokens.toLocaleString()} out`;
}

/**
 * Estimated token spend for the run, split into planning and generation. The
 * count is an estimate from prompt + response text — the agent CLI is driven as
 * plain text with no real usage object (see `token-usage.ts`) — so it is
 * labelled `~ est.` and meant for "how much did each session cost me," not
 * billing. Hidden until at least one call has been metered.
 */
export function TokenUsageBadge({ usage }: { usage: TokenUsage | undefined }) {
  if (!usage) return null;
  const planning = bucketTotal(usage.planning);
  const generation = bucketTotal(usage.generation);
  if (planning === 0 && generation === 0) return null;

  return (
    <div
      className="flex items-center gap-2 font-mono text-xs text-muted-foreground"
      title={`Estimated token usage (approximate; not billed)\n\n${tooltip("Planning", usage.planning)}\n${tooltip("Generation", usage.generation)}`}
    >
      <Coins className="size-3.5 shrink-0 text-amber-600 dark:text-amber-500" />
      <span className="tabular-nums">
        <span className="text-muted-foreground/70">plan</span>{" "}
        <span className="text-foreground">~{fmt(planning)}</span>
        <span className="mx-1.5 text-muted-foreground/40">·</span>
        <span className="text-muted-foreground/70">gen</span>{" "}
        <span className="text-foreground">~{fmt(generation)}</span>
      </span>
      <span className="text-[9px] uppercase tracking-wider text-muted-foreground/50">
        est. tokens
      </span>
    </div>
  );
}
