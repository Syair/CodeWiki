"use client";

import { useEffect, useRef, useState } from "react";
import { ChevronDown, Cpu, Loader2 } from "lucide-react";
import { AGENTS } from "@/lib/agents/catalog";
import { describeAgentSelection } from "@/lib/agents/selection-display";
import { AgentPicker } from "./agent-picker";
import { useAgents, type Agent } from "./use-agents";

type SelectionProps = {
  agents: Agent[] | null;
  agentId: string;
  model: string;
  setAgentId: (id: string) => void;
  setModel: (model: string) => void;
};

function displayFor(
  agents: readonly Agent[] | null | undefined,
  agentId: string,
  model: string | null | undefined,
) {
  return describeAgentSelection(
    agents && agents.length > 0 ? agents : AGENTS,
    agentId,
    model,
  );
}

/** Read-only identity for either the next global run or an immutable recorded
 * run. An unpinned CLI default is deliberately visible instead of "default". */
export function AgentModelBadge({
  agents,
  agentId,
  model,
  prefix = "Using",
  framed = true,
  className = "",
}: {
  agents?: readonly Agent[] | null;
  agentId: string;
  model: string | null | undefined;
  prefix?: string;
  framed?: boolean;
  className?: string;
}) {
  if (!agentId) return null;
  const display = displayFor(agents, agentId, model);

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
      <span className="shrink-0 text-muted-foreground/70">{prefix}</span>
      <span className="truncate text-foreground">{display.agentName}</span>
      <span className="shrink-0 text-muted-foreground/40">·</span>
      <span
        className={`truncate ${display.pinned ? "text-foreground" : "text-amber-700 dark:text-amber-400"}`}
      >
        {display.modelLabel}
      </span>
    </div>
  );
}

/** Editable global default embedded in an invocation form. It starts compact
 * so every dialog says what will run without repeating the full picker. */
export function AgentModelField({
  agents,
  agentId,
  model,
  setAgentId,
  setModel,
  label,
  availableOnly = false,
  disabled = false,
}: SelectionProps & {
  label?: string;
  availableOnly?: boolean;
  disabled?: boolean;
}) {
  const [editing, setEditing] = useState(false);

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
          ) : agentId ? (
            <AgentModelBadge
              agents={agents}
              agentId={agentId}
              model={model}
              framed={false}
            />
          ) : (
            <span className="text-xs text-amber-700 dark:text-amber-400">
              No coding Agent available on PATH.
            </span>
          )}
        </div>
        <button
          type="button"
          onClick={() => setEditing((open) => !open)}
          disabled={disabled || agents === null}
          className="rounded-md px-2 py-1 text-xs font-medium text-primary hover:bg-primary/10 disabled:cursor-not-allowed disabled:opacity-50"
        >
          {editing && !disabled ? "Done" : "Change global default"}
        </button>
      </div>

      {editing && !disabled ? (
        <div className="mt-2 rounded-md border border-border bg-background p-3">
          <AgentPicker
            agents={agents}
            agentId={agentId}
            onSelect={setAgentId}
            availableOnly={availableOnly}
            model={model}
            onSelectModel={setModel}
          />
          <p className="mt-2 text-[10px] text-muted-foreground">
            Saved globally. Changes apply to future CLI runs; an active run keeps
            the Agent and model it started with.
          </p>
        </div>
      ) : null}
    </div>
  );
}

/** Persistent app-header control for the Agent/model used by future CLI runs. */
export function GlobalAgentControl() {
  const { agents, agentId, setAgentId, model, setModel, loadError } = useAgents();
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const display = agentId ? displayFor(agents, agentId, model) : null;

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: MouseEvent) => {
      if (ref.current && !ref.current.contains(event.target as Node)) setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  return (
    <div className="relative" ref={ref}>
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        aria-expanded={open}
        aria-haspopup="dialog"
        title={display?.title ?? "Choose the coding Agent used for generation"}
        className="flex h-8 max-w-72 items-center gap-1.5 rounded-md border border-border bg-background px-2 text-xs hover:bg-muted sm:px-2.5"
      >
        {agents === null ? (
          <Loader2 className="size-3.5 shrink-0 animate-spin text-muted-foreground" />
        ) : (
          <Cpu className="size-3.5 shrink-0 text-sky-600 dark:text-sky-500" />
        )}
        <span className="hidden max-w-52 truncate font-mono text-[11px] text-foreground lg:inline">
          {display?.summary ?? (agents === null ? "Detecting Agents…" : "No Agent")}
        </span>
        <span className="hidden max-w-32 truncate font-mono text-[11px] text-foreground md:inline lg:hidden">
          {display?.modelLabel ?? (agents === null ? "Detecting…" : "No Agent")}
        </span>
        <ChevronDown className="hidden size-3 shrink-0 text-muted-foreground sm:block" />
      </button>

      {open ? (
        <div
          role="dialog"
          aria-label="Generation Agent and model"
          className="fixed inset-x-2 top-14 z-50 rounded-lg border border-border bg-popover p-3 shadow-xl sm:absolute sm:inset-x-auto sm:right-0 sm:top-9 sm:w-[25rem]"
        >
          <div className="mb-3">
            <p className="text-xs font-semibold">Generation default</p>
            <p className="mt-0.5 text-[11px] text-muted-foreground">
              Used by every future planning, generation, regeneration, and repair
              run in CodeWiki.
            </p>
          </div>
          <AgentPicker
            agents={agents}
            agentId={agentId}
            onSelect={setAgentId}
            availableOnly
            model={model}
            onSelectModel={setModel}
          />
          {loadError ? (
            <p className="mt-2 text-[11px] text-red-700 dark:text-red-300">
              {loadError}
            </p>
          ) : null}
          <p className="mt-3 border-t border-border pt-2 text-[10px] text-muted-foreground">
            “CLI default · not pinned” means CodeWiki does not pass --model; the
            selected CLI decides from its own configuration.
          </p>
        </div>
      ) : null}
    </div>
  );
}
