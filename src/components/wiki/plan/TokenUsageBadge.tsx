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

type Precision = "exact" | "mixed" | "estimated";

function precisionForBucket(b: TokenBucket): Precision {
  const measured = b.measuredCalls ?? 0;
  if (b.calls > 0 && measured === b.calls) return "exact";
  if (measured > 0) return "mixed";
  return "estimated";
}

function precisionForUsage(usage: TokenUsage): Precision {
  const active = [usage.planning, usage.generation].filter((b) => b.calls > 0);
  const measured = active.reduce((total, b) => total + (b.measuredCalls ?? 0), 0);
  const calls = active.reduce((total, b) => total + b.calls, 0);
  if (calls > 0 && measured === calls) return "exact";
  if (measured > 0) return "mixed";
  return "estimated";
}

function precisionDescription(precision: Precision): string {
  if (precision === "exact") return "provider-reported";
  if (precision === "mixed") return "provider-reported and estimated";
  return "estimated from prompt and response text";
}

function tooltip(label: string, b: TokenBucket): string {
  const precision = precisionForBucket(b);
  const prefix = precision === "exact" ? "" : "~";
  return `${label}: ${prefix}${bucketTotal(b).toLocaleString()} tokens (${precisionDescription(precision)})\n  ${b.calls} agent call${b.calls === 1 ? "" : "s"} · ${prefix}${b.promptTokens.toLocaleString()} in · ${prefix}${b.outputTokens.toLocaleString()} out`;
}

/**
 * Token spend for the run, split into planning and generation. API Agents can
 * provide exact usage while plain-text CLI Agents remain estimated. Mixed runs
 * are labelled explicitly so these totals are never presented as billing data.
 */
export function TokenUsageBadge({ usage }: { usage: TokenUsage | undefined }) {
  if (!usage) return null;
  const planning = bucketTotal(usage.planning);
  const generation = bucketTotal(usage.generation);
  if (planning === 0 && generation === 0) return null;

  const precision = precisionForUsage(usage);
  const prefix = precision === "exact" ? "" : "~";
  const label =
    precision === "exact"
      ? "provider tokens"
      : precision === "mixed"
        ? "mixed tokens"
        : "est. tokens";

  return (
    <div
      className="flex items-center gap-2 font-mono text-xs text-muted-foreground"
      title={`Token usage (${precisionDescription(precision)}; not a billing statement)\n\n${tooltip("Planning", usage.planning)}\n${tooltip("Generation", usage.generation)}`}
    >
      <Coins className="size-3.5 shrink-0 text-amber-600 dark:text-amber-500" />
      <span className="tabular-nums">
        <span className="text-muted-foreground/70">plan</span>{" "}
        <span className="text-foreground">{prefix}{fmt(planning)}</span>
        <span className="mx-1.5 text-muted-foreground/40">·</span>
        <span className="text-muted-foreground/70">gen</span>{" "}
        <span className="text-foreground">{prefix}{fmt(generation)}</span>
      </span>
      <span className="text-[9px] uppercase tracking-wider text-muted-foreground/50">
        {label}
      </span>
    </div>
  );
}
