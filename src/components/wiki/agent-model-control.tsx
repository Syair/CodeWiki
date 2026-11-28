"use client";

import { useState } from "react";
import { Cpu, Loader2, SlidersHorizontal } from "lucide-react";
import { AGENTS } from "@/lib/agents/catalog";
import type { AgentSelection } from "@/lib/agents/preferences";
import { describeAgentSelection } from "@/lib/agents/selection-display";
import type { RunAgentRef } from "@/lib/runs/run-model";
import { AgentPicker } from "./agent-picker";
import { useAgents, type Agent, type AgentChoice } from "./use-agents";
import { Link } from "@/components/wiki/project-link";

function displayFor(
  agents: readonly Agent[] | null | undefined,
  agentId: string,
  model: string | null | undefined,
  effort?: string | null,
) {
  return describeAgentSelection(
    agents && agents.length > 0 ? agents : AGENTS,
    agentId,
    model,
    effort,
  );
}

/** Read-only identity for either the next run (a profile's
 * {@link AgentSelection}) or an immutable recorded run ({@link RunAgentRef}).
 * An unpinned CLI default is deliberately visible instead of "default". */
export function AgentModelBadge({
  agents,
  selection,
  prefix = "Using",
  framed = true,
  className = "",
}: {
  agents?: readonly Agent[] | null;
  selection: AgentSelection | RunAgentRef;
  prefix?: string;
  framed?: boolean;
  className?: string;
}) {
  const agentId = "agentId" in selection ? selection.agentId : selection.id;
  if (!agentId) return null;
  const display = displayFor(agents, agentId, selection.model, selection.effort);

  return (
    <div
      className={`inline-flex min-w-0 items-center gap-1.5 font-mono text-[11px] text-muted-foreground ${
        framed
          ? "rounded-md border border-border bg-background px-2 py-1"
          : ""
      } ${className}`}
      title={display.title}
    >
      <Cpu className="size-3.5 shrink-0 text-sky-600 dark:text-sky-500" />
      {/* Plain muted, not a /70 of it: on the page background a /70 falls to
          3:1, an axe finding wherever the badge sits unframed. */}
      <span className="shrink-0 text-muted-foreground">{prefix}</span>
      <span className="truncate text-foreground">{display.agentName}</span>
      <span className="shrink-0 text-muted-foreground/40">·</span>
      <span
        className={`truncate ${display.pinned ? "text-foreground" : "text-amber-700 dark:text-amber-400"}`}
      >
        {display.modelLabel}
      </span>
      {display.effortLabel ? (
        <span className="shrink-0 text-muted-foreground">
          · {display.effortLabel}
        </span>
      ) : null}
    </div>
  );
}

/** Editable feature profile embedded in an invocation form. It starts compact
 * so every dialog says what will run without repeating the full picker. */
export function AgentModelField({
  choice,
  label,
  availableOnly = false,
  disabled = false,
}: {
  choice: AgentChoice;
  label?: string;
  availableOnly?: boolean;
  disabled?: boolean;
}) {
  const [editing, setEditing] = useState(false);
  const { agents, selection, set, canRun, unavailableReason } = choice;

  return (
    <div>
      <div className="flex flex-wrap items-center gap-3 rounded-lg border border-border bg-muted/20 px-4 py-3">
        <div className="min-w-0 flex-1">
          {label ? (
            <p className="mb-1 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
              {label}
            </p>
          ) : null}
          {agents === null ? (
            <span className="flex items-center gap-2 text-xs text-muted-foreground">
              <Loader2 className="size-3.5 animate-spin" /> Detecting Agents…
            </span>
          ) : canRun ? (
            <AgentModelBadge agents={agents} selection={selection} framed={false} />
          ) : (
            <span className="text-xs text-amber-700 dark:text-amber-400">
              {unavailableReason}
            </span>
          )}
        </div>
        <button
          type="button"
          onClick={() => setEditing((open) => !open)}
          disabled={disabled || agents === null}
          className="rounded-md px-2 py-1 text-xs font-medium text-primary hover:bg-primary/10 disabled:cursor-not-allowed disabled:opacity-50"
        >
          {editing && !disabled ? "Done" : "Change profile"}
        </button>
      </div>

      {editing && !disabled ? (
        <div className="mt-2 rounded-md border border-border bg-background p-3">
          <AgentPicker
            agents={agents}
            agentId={selection.agentId}
            onSelect={set.agent}
            availableOnly={availableOnly}
            model={selection.model}
            onSelectModel={set.model}
            effort={selection.effort}
            onSelectEffort={set.effort}
          />
          <p className="mt-2 text-[10px] text-muted-foreground">
            Saved for this feature. Changes apply to future CLI runs; an active
            run keeps the Agent, model, and effort it started with.
          </p>
        </div>
      ) : null}
    </div>
  );
}

/** Header summary and entry point for feature-scoped model setup. */
export function GlobalAgentControl() {
  const { agents, selection, canRun } = useAgents({ profile: "generation" });
  const display = canRun
    ? displayFor(agents, selection.agentId, selection.model, selection.effort)
    : null;

  return (
    <Link
      href="/wiki/models"
      title={
        display
          ? `Page writing: ${display.title}. Open Model setup.`
          : "Open feature-specific Model setup"
      }
      className="flex h-8 max-w-72 items-center gap-1.5 rounded-md border border-border bg-background px-2 text-xs hover:bg-muted sm:px-2.5"
    >
      {agents === null ? (
        <Loader2 className="size-3.5 shrink-0 animate-spin text-muted-foreground" />
      ) : (
        <Cpu className="size-3.5 shrink-0 text-sky-600 dark:text-sky-500" />
      )}
      <span className="hidden shrink-0 text-[11px] font-medium sm:inline">
        Models
      </span>
      <span className="hidden max-w-40 truncate font-mono text-[10px] text-muted-foreground lg:inline">
        {display?.modelLabel ?? (agents === null ? "Detecting…" : "No Agent")}
      </span>
      <SlidersHorizontal className="size-3 shrink-0 text-muted-foreground" />
    </Link>
  );
}
