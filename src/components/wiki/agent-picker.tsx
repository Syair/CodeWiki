"use client";

import { Loader2 } from "lucide-react";
import type { Agent } from "./use-agents";
import type {
  AgentEffortOption,
  AgentModelOption,
} from "@/lib/agents/catalog";

/**
 * Shared Agent selection list (ADR-0006) used by the persistent header control
 * and the expandable invocation fields: detected coding-agent CLIs as a radio
 * list, with loading / none-found / none-executable states.
 *
 * `availableOnly` hides not-on-PATH entries instead of rendering them disabled
 * (PlanShell's variant).
 */
export function AgentPicker({
  agents,
  agentId,
  onSelect,
  availableOnly = false,
  model = "",
  onSelectModel,
  effort = "",
  onSelectEffort,
}: {
  /** Detected agents, or null while the fetch is in flight. */
  agents: Agent[] | null;
  /** Currently selected agent id ("" for none). */
  agentId: string;
  onSelect: (id: string) => void;
  availableOnly?: boolean;
  /** Selected `--model` for the current agent ("" = the CLI default). */
  model?: string;
  /** Provide together with `model` to show the per-agent model sub-picker. */
  onSelectModel?: (model: string) => void;
  /** Selected effort for the pinned model ("" = the CLI default). */
  effort?: string;
  onSelectEffort?: (effort: string) => void;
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
        No Agents are configured. Install <code>claude</code> or{" "}
        <code>codex</code>, or save a DeepSeek API key above.
      </p>
    );
  }

  const noneExecutable = agents.length > 0 && !agents.some((a) => a.available);

  return (
    <>
      <ul className="space-y-1.5">
        {listed.map((a) => {
          const selected = a.id === agentId;
          const selectedModel = a.model?.options.find(
            (option) => option.id === model,
          );
          const supportedEfforts = a.effort?.options.filter((option) =>
            selectedModel?.efforts?.includes(option.id),
          );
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
                      {a.transport === "api" ? "API" : a.binary}
                    </span>
                  </span>
                  {a.available && a.transport === "cli" ? (
                    <span className="block truncate font-mono text-[10px] text-muted-foreground">
                      {a.version ?? "version unknown"} · {a.path}
                    </span>
                  ) : a.available ? (
                    <span className="text-[11px] text-muted-foreground">
                      {a.api?.credentialSource === "environment"
                        ? "API key from environment"
                        : "API key stored for this OS user"}
                      {" · requested source windows leave this machine"}
                    </span>
                  ) : (
                    <span className="text-[11px] text-muted-foreground">
                      {a.transport === "api"
                        ? "Save an API key above or configure the environment"
                        : "Not on PATH"}
                    </span>
                  )}
                </span>
              </button>
              {selected &&
                a.available &&
                onSelectModel &&
                a.model &&
                a.model.options.length > 0 && (
                  <ModelPicker
                    options={a.model.options}
                    model={model}
                    onSelect={onSelectModel}
                  />
                )}
              {selected &&
                a.available &&
                a.modelCompatibility?.warning && (
                  <p
                    role="status"
                    className="ml-6 mt-2 rounded-md border border-amber-300 bg-amber-50 px-2.5 py-2 text-[11px] leading-4 text-amber-900 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-100"
                  >
                    {a.modelCompatibility.warning}
                  </p>
                )}
              {selected &&
                a.available &&
                onSelectEffort &&
                supportedEfforts &&
                supportedEfforts.length > 0 && (
                  <EffortPicker
                    options={supportedEfforts}
                    effort={effort}
                    onSelect={onSelectEffort}
                  />
                )}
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

function EffortPicker({
  options,
  effort,
  onSelect,
}: {
  options: readonly AgentEffortOption[];
  effort: string;
  onSelect: (effort: string) => void;
}) {
  const choices: readonly { id: string; label: string }[] = [
    { id: "", label: "Provider default" },
    ...options,
  ];
  return (
    <div className="mt-2 pl-6">
      <p className="mb-1 text-[10px] font-medium uppercase tracking-wider text-muted-foreground">
        Effort{" "}
        <span className="normal-case tracking-normal">
          · lower uses fewer reasoning tokens
        </span>
      </p>
      <div className="flex flex-wrap gap-1.5">
        {choices.map((option) => {
          const active = option.id === effort;
          return (
            <button
              key={option.id || "__default_effort"}
              type="button"
              onClick={() => onSelect(option.id)}
              className={`rounded-md border px-2 py-1 text-[11px] transition-colors ${
                active
                  ? "border-primary bg-primary/10 font-medium text-foreground"
                  : "border-border text-muted-foreground hover:bg-muted/50"
              }`}
            >
              {option.label}
            </button>
          );
        })}
      </div>
    </div>
  );
}

/**
 * The per-agent `--model` sub-picker: a segmented row of the agent's
 * allowlisted choices plus a provider default that omits an explicit model.
 * Shown only under the selected agent when the caller wires
 * `model` + `onSelectModel`.
 */
function ModelPicker({
  options,
  model,
  onSelect,
}: {
  options: readonly AgentModelOption[];
  model: string;
  onSelect: (model: string) => void;
}) {
  const chip = (id: string, label: string) => {
    const active = id === model;
    return (
      <button
        key={id || "__default"}
        type="button"
        onClick={() => onSelect(id)}
        className={`rounded-md border px-2 py-1 text-[11px] transition-colors ${
          active
            ? "border-primary bg-primary/10 font-medium text-foreground"
            : "border-border text-muted-foreground hover:bg-muted/50"
        }`}
      >
        {label}
      </button>
    );
  };
  return (
    <div className="mt-1.5 pl-6">
      <p className="mb-1 text-[10px] font-medium uppercase tracking-wider text-muted-foreground">
        Model <span className="normal-case tracking-normal">· saved for this feature</span>
      </p>
      <div className="flex flex-wrap gap-1.5">
        {chip("", "Provider default")}
        {options.map((o) => chip(o.id, o.label))}
      </div>
    </div>
  );
}
