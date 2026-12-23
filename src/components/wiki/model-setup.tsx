"use client";

import {
  BrainCircuit,
  FileText,
  Loader2,
  MessageCircleQuestion,
  Sparkles,
  Wrench,
  type LucideIcon,
} from "lucide-react";
import {
  AGENT_FEATURE_PROFILES,
  type AgentFeatureProfile,
} from "@/lib/agents/preferences";
import { AgentPicker } from "./agent-picker";
import { Link } from "./project-link";
import { AgentModelBadge } from "./agent-model-control";
import { useAgentSettings } from "./use-agents";
import { DecisionSetup } from "./decision-setup";
import { DEEPSEEK_AGENT, DeepSeekCredentialControl } from "./deepseek-credential-control";

const PROFILE_ICONS: Record<AgentFeatureProfile, LucideIcon> = {
  planning: BrainCircuit,
  generation: FileText,
  maintenance: Wrench,
  ask: MessageCircleQuestion,
  workspaceAsk: MessageCircleQuestion,
};

export function ModelSetup({ returnTo }: { returnTo?: string | null }) {
  const {
    agents,
    selections,
    setAgentId,
    setModel,
    setEffort,
    refreshAgents,
    loadError,
  } = useAgentSettings(true, { rescan: true });
  const deepseek = agents?.find((agent) => agent.id === DEEPSEEK_AGENT?.id) ?? null;

  return (
    // The route's scroll container, so it needs to be keyboard-scrollable:
    // `#main-content` above is `tabIndex={-1}` (a skip-link target, not a tab
    // stop) and this page's own focusable content is inside cards that a
    // reader may never reach — while Agents are still being detected there is
    // no focusable content in here at all, which is the state axe's
    // `scrollable-region-focusable` caught. A named `region` with a tab stop
    // gives Arrow/PageDown somewhere to land and announces what it holds.
    <div
      role="region"
      aria-label="Model setup"
      tabIndex={0}
      className="min-h-0 flex-1 overflow-y-auto outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
    >
      <div className="mx-auto w-full max-w-5xl px-5 py-8 sm:px-8 sm:py-10">
        <div className="max-w-3xl">
          {returnTo && (
            <Link href={returnTo} className="mb-5 inline-flex text-sm text-primary hover:underline">
              ← Return to task
            </Link>
          )}
          <p className="mb-2 text-xs font-semibold uppercase tracking-wider text-primary">
            Cost and quality
          </p>
          <h1 className="text-2xl font-semibold tracking-tight sm:text-3xl">
            Model setup
          </h1>
          <p className="mt-3 text-sm leading-6 text-muted-foreground">
            Choose the coding Agent, model, and reasoning effort for each kind
            of work. Settings are saved in this browser and snapshotted when a
            run starts.
          </p>
        </div>

        {/* The page is several screens long. The sections people rarely touch
            (a provider key, decision acceleration) come last. */}
        <nav aria-label="Sections of Model setup" className="mt-5 flex flex-wrap gap-2">
          {[
            ...AGENT_FEATURE_PROFILES.map(({ id, label }) => ({ href: `#profile-${id}`, label })),
            { href: "#api-credential", label: "API credential" },
            { href: "#decision-setup-title", label: "Decision acceleration" },
          ].map(({ href, label }) => (
            <a
              key={href}
              href={href}
              className="rounded-md border border-border bg-card px-2.5 py-1 text-xs font-medium text-muted-foreground transition-colors hover:border-foreground/30 hover:text-foreground"
            >
              {label}
            </a>
          ))}
        </nav>

        <div className="mt-6 rounded-lg border border-sky-200 bg-sky-50/70 px-4 py-3 text-sm text-sky-950 dark:border-sky-900 dark:bg-sky-950/30 dark:text-sky-100">
          <div className="flex items-start gap-2.5">
            <Sparkles className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
            <p>
              A practical default is a stronger model for Planning &amp; survey,
              a middle tier at Medium effort for Page writing, and Low or Medium
              effort for routine Maintenance.
            </p>
          </div>
        </div>

        {loadError ? (
          <p className="mt-6 rounded-lg border border-red-300 bg-red-50 px-4 py-3 text-sm text-red-900 dark:border-red-900 dark:bg-red-950/40 dark:text-red-100">
            {loadError}
          </p>
        ) : null}

        <div className="mt-8 grid gap-5">
          {AGENT_FEATURE_PROFILES.map((profile) => {
            const Icon = PROFILE_ICONS[profile.id];
            const selection = selections[profile.id];
            const candidates = profile.id === "workspaceAsk" ? agents?.filter(agent => agent.transport === "api") : agents;
            return (
              <section
                key={profile.id}
                aria-labelledby={`profile-${profile.id}`}
                className="rounded-xl border border-border bg-card shadow-sm"
              >
                <div className="border-b border-border bg-muted/20 px-5 py-4 sm:px-6">
                  <div className="flex flex-wrap items-start gap-3">
                    <div className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary">
                      <Icon className="size-4" aria-hidden="true" />
                    </div>
                    <div className="min-w-0 flex-1">
                      <h2
                        id={`profile-${profile.id}`}
                        className="scroll-mt-10 text-base font-semibold"
                      >
                        {profile.label}
                      </h2>
                      <p className="mt-1 text-xs leading-5 text-muted-foreground">
                        {profile.description}
                      </p>
                    </div>
                    <AgentModelBadge agents={candidates ?? null} selection={selection} prefix="Current" />
                  </div>
                </div>

                <div className="px-5 py-5 sm:px-6">
                  {agents === null ? (
                    <div className="flex items-center gap-2 py-4 text-sm text-muted-foreground">
                      <Loader2 className="size-4 animate-spin" />
                      Detecting coding Agents…
                    </div>
                  ) : (
                    <AgentPicker
                      agents={candidates ?? []}
                      agentId={selection.agentId}
                      onSelect={(id) => setAgentId(profile.id, id)}
                      model={selection.model}
                      onSelectModel={(model) => setModel(profile.id, model)}
                      effort={selection.effort}
                      onSelectEffort={(effort) =>
                        setEffort(profile.id, effort)
                      }
                    />
                  )}
                  <p className="mt-4 border-t border-border pt-3 text-xs leading-5 text-muted-foreground">
                    <span className="font-medium text-foreground">
                      Recommendation:
                    </span>{" "}
                    {profile.recommendation}
                  </p>
                </div>
              </section>
            );
          })}
        </div>

        <p className="mt-6 text-xs leading-5 text-muted-foreground">
          Provider default leaves the model or effort to the selected Agent.
          Pin both when you want predictable behavior per feature.
        </p>

        <div id="api-credential" className="mt-8 scroll-mt-6">
          <DeepSeekCredentialControl
            agent={deepseek}
            onRefresh={refreshAgents}
            loading={agents === null}
          />
          <div className="mt-3 rounded-lg border border-amber-200 bg-amber-50/70 px-4 py-3 text-xs leading-5 text-amber-950 dark:border-amber-900 dark:bg-amber-950/30 dark:text-amber-100">
            API Agents send only the tracked source windows they request to their
            provider. Credentials stay server-side and are never saved with model
            preferences in this browser.
          </div>
        </div>

        <DecisionSetup />
      </div>
    </div>
  );
}
