"use client";

import { useState } from "react";
import Link from "next/link";
import { ChevronDown, FileWarning, Loader2, Wrench } from "lucide-react";
import { GEN_PHASE_LABEL } from "./vocab";
import { useAgents } from "./use-agents";
import { useReformat } from "./use-reformat";
import { AgentModelBadge } from "./agent-model-control";
import { MissingEvidenceConfirmButton, MissingEvidenceStep } from "./missing-evidence-step";

/**
 * The reader's fallback when a page file no longer compiles — usually an
 * external agent edited `.codewiki/<slug>.mdx` and broke the frontmatter,
 * components, or MDX. Instead of the Next error boundary, the reader shows
 * what's wrong and offers the one-click repair: reformat, which re-authors
 * the page's structure with an agent while preserving its content.
 *
 * The broken file still holds evidence values the code clone may lack, so
 * the reformat can be refused for missing evidence (ADR-0059); this view is
 * the only surface such a Page has, so its confirm step is offered here
 * (`useReformat`).
 */
export function MalformedPageView({
  slug,
  errors,
  source,
  trunk = null,
}: {
  slug: string;
  errors: string[];
  source: string;
  /**
   * The trunk a Missing-evidence confirmation names; null names "the trunk".
   * The reader passes none: a Page that will not render gets no git work,
   * and the refusal the step shows names the trunk itself.
   */
  trunk?: string | null;
}) {
  const { agents, agentId, model, effort } = useAgents({
    profile: "maintenance",
  });
  const { progress, running, reformat, errorFor, refusalFor, confirm } = useReformat({
    slugs: [slug],
    agent: { agentId, model, effort },
  });
  const error = errorFor(slug);
  const pending = refusalFor(slug);
  const [showSource, setShowSource] = useState(false);

  const availableAgents = agents?.filter((a) => a.available) ?? [];
  const canReformat = !!agentId && availableAgents.length > 0;

  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto max-w-3xl px-8 pb-24 pt-16">
        <div className="rounded-lg border border-fuchsia-300 bg-fuchsia-50/50 px-6 py-5 dark:border-fuchsia-900 dark:bg-fuchsia-950/20">
          <h1 className="flex items-center gap-2 text-lg font-semibold tracking-tight text-fuchsia-900 dark:text-fuchsia-100">
            <FileWarning className="size-5 shrink-0" />
            This page can&rsquo;t be rendered
          </h1>
          <p className="mt-2 text-sm text-fuchsia-900/90 dark:text-fuchsia-100/90">
            <code className="font-mono text-xs">.codewiki/{slug}.mdx</code> no
            longer parses as valid wiki MDX — usually because it was edited
            outside CodeWiki. Its content is still on disk; reformatting
            re-authors the structure (frontmatter, components, links) with an
            agent while preserving that content.
          </p>

          <ul className="mt-3 space-y-1">
            {errors.map((e, i) => (
              <li
                key={i}
                className="font-mono text-xs text-fuchsia-900/80 dark:text-fuchsia-100/80"
              >
                {e}
              </li>
            ))}
          </ul>

          {/* Above the control that answers it, whose label points up at
              the fetch this refusal names. */}
          {pending && (
            <div className="mt-4">
              <MissingEvidenceStep refusal={pending} trunk={trunk} />
            </div>
          )}

          <div className="mt-4 flex flex-wrap items-center gap-2">
            {agentId ? (
              <AgentModelBadge
                agents={agents}
                agentId={progress.runAgent?.id ?? agentId}
                model={progress.runAgent?.model ?? model}
                effort={progress.runAgent?.effort ?? effort}
                prefix={running ? "Run" : "Using"}
              />
            ) : null}
            {pending === null ? (
              <button
                onClick={() => {
                  if (!running) void reformat(slug);
                }}
                disabled={running || !canReformat}
                className="flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {running ? (
                  <Loader2 className="size-3 animate-spin" />
                ) : (
                  <Wrench className="size-3" />
                )}
                {running
                  ? GEN_PHASE_LABEL[progress.phase] ?? "Reformatting…"
                  : "Reformat this page"}
              </button>
            ) : (
              // The refusal is the step, not a failed run to try again: a
              // plain reformat would meet it anew. The confirmation re-runs
              // the reformat, so it needs an Agent as the reformat does.
              <MissingEvidenceConfirmButton
                refusal={pending}
                trunk={trunk}
                onConfirm={() => confirm(slug)}
                disabled={running || !canReformat}
                busy={running}
                busyLabel={GEN_PHASE_LABEL[progress.phase] ?? "Reformatting…"}
                className="flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-50"
              />
            )}
            <Link
              href="/wiki/drift"
              className="rounded-md px-2.5 py-1.5 text-xs text-muted-foreground hover:bg-muted hover:text-foreground"
            >
              See all malformed pages
            </Link>
          </div>

          {agents !== null && availableAgents.length === 0 && (
            <p className="mt-3 text-xs text-fuchsia-900/80 dark:text-fuchsia-100/80">
              No coding agents detected on PATH — install <code>claude</code>{" "}
              or <code>codex</code> to reformat from here, or fix the file by
              hand.
            </p>
          )}

          {error && (
            <p className="mt-3 text-xs text-rose-700 dark:text-rose-300">
              {error}
            </p>
          )}
        </div>

        <button
          onClick={() => setShowSource((v) => !v)}
          className="mt-6 flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
        >
          Raw source
          <ChevronDown
            className={`size-3 transition-transform ${showSource ? "rotate-180" : ""}`}
          />
        </button>
        {showSource && (
          <pre className="mt-2 overflow-x-auto rounded-lg border border-border bg-muted/40 p-4 font-mono text-xs leading-relaxed">
            {source}
          </pre>
        )}
      </div>
    </div>
  );
}
