"use client";

import { Loader2 } from "lucide-react";
import type { Agent } from "./use-agents";

/**
 * The Agent selection list (ADR-0006) every generation surface shows: detected
 * coding-agent CLIs as a radio list, with loading / none-found / none-executable
 * states. Before this file existed, GenerateModal, RegenerateModal, and
 * PlanShell each carried a verbatim copy.
 *
 * `availableOnly` hides not-on-PATH entries instead of rendering them disabled
 * (PlanShell's variant).
 */
export function AgentPicker({
  agents,
  agentId,
  onSelect,
  availableOnly = false,
}: {
  /** Detected agents, or null while the fetch is in flight. */
  agents: Agent[] | null;
  /** Currently selected agent id ("" for none). */
  agentId: string;
  onSelect: (id: string) => void;
  availableOnly?: boolean;
}) {
  if (agents === null) {
    return (
      <div className="flex items-center gap-2 px-1 py-2 text-xs text-muted-foreground">
        <Loader2 className="size-3.5 animate-spin" />
        Detecting…
      </div>
    );
  }

  const listed = availableOnly ? agents.filter((a) => a.available) : agents;
  if (listed.length === 0) {
    return (
      <p className="rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-900 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-100">
        No agents found. Install <code>claude</code> or <code>codex</code> and
        refresh.
      </p>
    );
  }

  const noneExecutable = agents.length > 0 && !agents.some((a) => a.available);

  return (
    <>
      <ul className="space-y-1.5">
        {listed.map((a) => {
          const selected = a.id === agentId;
          return (
            <li key={a.id}>
              <button
                type="button"
                onClick={() => a.available && onSelect(a.id)}
                disabled={!a.available}
                className={`flex w-full items-start gap-3 rounded-md border px-3 py-2 text-left transition-colors ${
                  selected
                    ? "border-primary bg-primary/5"
                    : "border-border hover:bg-muted/50"
                } ${!a.available ? "opacity-60" : ""}`}
              >
                <span
                  className={`mt-0.5 size-3 shrink-0 rounded-full border-2 ${
                    selected
                      ? "border-primary bg-primary"
                      : "border-muted-foreground/40"
                  }`}
                />
                <span className="min-w-0 flex-1">
                  <span className="flex items-center gap-1.5">
                    <span className="text-sm font-medium">{a.name}</span>
                    <span className="rounded bg-muted px-1 py-0.5 font-mono text-[10px] text-muted-foreground">
                      {a.binary}
                    </span>
                  </span>
                  {a.available ? (
                    <span className="block truncate font-mono text-[10px] text-muted-foreground">
                      {a.version ?? "version unknown"} · {a.path}
                    </span>
                  ) : (
                    <span className="text-[11px] text-muted-foreground">
                      Not on PATH
                    </span>
                  )}
                </span>
              </button>
            </li>
          );
        })}
      </ul>
      {noneExecutable && !availableOnly && (
        <p className="mt-2 text-[11px] text-amber-700 dark:text-amber-400">
          None of the detected entries are currently executable.
        </p>
      )}
    </>
  );
}
