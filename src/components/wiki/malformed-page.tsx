"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ChevronDown, FileWarning, Loader2, Wrench } from "lucide-react";
import {
  GEN_PHASE_LABELS,
  INITIAL_GEN_PROGRESS,
  reduceGenEvent,
  runGeneration,
} from "@/lib/wiki/gen-events";
import { useAgents } from "./use-agents";
import { AgentModelBadge } from "./agent-model-control";

/**
 * The reader's fallback when a page file no longer compiles — usually an
 * external agent edited `.codewiki/<slug>.mdx` and broke the frontmatter,
 * components, or MDX. Instead of the Next error boundary, the reader shows
 * what's wrong and offers the one-click repair: reformat, which re-authors
 * the page's structure with an agent while preserving its content.
 */
export function MalformedPageView({
  slug,
  errors,
  source,
}: {
  slug: string;
  errors: string[];
  source: string;
}) {
  const router = useRouter();
  const { agents, agentId, model, effort } = useAgents({
    profile: "maintenance",
  });
  const [progress, setProgress] = useState(INITIAL_GEN_PROGRESS);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showSource, setShowSource] = useState(false);

  const availableAgents = agents?.filter((a) => a.available) ?? [];

  const reformat = async () => {
    setRunning(true);
    setError(null);
    setProgress(INITIAL_GEN_PROGRESS);
    try {
      const outcome = await runGeneration(
        {
          agentId,
          profile: "maintenance",
          model,
          effort,
          overwriteSlug: slug,
          reformat: true,
        },
        { onEvent: (ev) => setProgress((p) => reduceGenEvent(p, ev)) },
      );
      if (outcome.ok) router.refresh();
      else if (!outcome.cancelled) setError(outcome.message);
    } finally {
      setRunning(false);
    }
  };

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
            <button
              onClick={reformat}
              disabled={running || !agentId || availableAgents.length === 0}
              className="flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {running ? (
                <Loader2 className="size-3 animate-spin" />
              ) : (
                <Wrench className="size-3" />
              )}
              {running
                ? GEN_PHASE_LABELS[progress.phase] ?? "Reformatting…"
                : "Reformat this page"}
            </button>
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
