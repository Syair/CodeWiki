"use client";

import { Cpu } from "lucide-react";
import type { OutlineStateSnapshot } from "./types";

/**
 * Names the coding agent + model driving generation, shown beside the token
 * estimate on the batch progress strip. Reads the server-recorded run agent
 * (set when the batch was approved) rather than the client picker, so it stays
 * correct after a reload. `model` is null when no `--model` was selected and
 * the CLI runs its own default — shown as "default". Hidden until a batch has
 * been approved (i.e. `runAgent` is set).
 */
export function RunModelBadge({
  runAgent,
}: {
  runAgent: OutlineStateSnapshot["runAgent"];
}) {
  if (!runAgent) return null;
  const model = runAgent.model ?? "default";

  return (
    <div
      className="flex items-center gap-1.5 font-mono text-xs text-muted-foreground"
      title={`Generating with ${runAgent.id}${
        runAgent.model ? ` (--model ${runAgent.model})` : " (CLI default model)"
      }`}
    >
      <Cpu className="size-3.5 shrink-0 text-sky-600 dark:text-sky-500" />
      <span className="tabular-nums">
        <span className="text-muted-foreground/70">{runAgent.id}</span>
        <span className="mx-1.5 text-muted-foreground/40">·</span>
        <span className="text-foreground">{model}</span>
      </span>
    </div>
  );
}
