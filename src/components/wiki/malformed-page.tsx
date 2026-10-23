"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ChevronDown, FileWarning, Loader2, ShieldCheck, Wrench } from "lucide-react";
import {
  GEN_PHASE_LABELS,
  INITIAL_GEN_PROGRESS,
  reduceGenEvent,
  runGeneration,
} from "@/lib/wiki/generate/gen-events";
import {
  confirmationFor,
  type CheckoutRemedyRefusal,
  type MissingEvidenceConfirmation,
} from "@/lib/wiki/publish/checkout-refusal";
import { useAgents } from "./use-agents";
import { AgentModelBadge } from "./agent-model-control";
import { MissingEvidenceStep } from "./missing-evidence-step";
import { confirmMissingEvidenceLabel } from "./vocab";

/**
 * The reader's fallback when a page file no longer compiles — usually an
 * external agent edited `.codewiki/<slug>.mdx` and broke the frontmatter,
 * components, or MDX. Instead of the Next error boundary, the reader shows
 * what's wrong and offers the one-click repair: reformat, which re-authors
 * the page's structure with an agent while preserving its content.
 *
 * Reformat regenerates a Page on disk, so in a wiki repository Monotone
 * capture can refuse it as `evidence-missing` (ADR-0059): the broken file
 * still holds evidence values, and the code clone may lack them. This view is
 * the only surface such a Page has, since it never renders the freshness
 * dialog, so the refusal's confirm step is offered here, and the confirmation
 * re-runs the reformat carrying exactly the refusal's values and read time.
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
  const router = useRouter();
  const { agents, agentId, model, effort } = useAgents({
    profile: "maintenance",
  });
  const [progress, setProgress] = useState(INITIAL_GEN_PROGRESS);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The `evidence-missing` refusal a human answers next; a second refusal
  // replaces it, read time and all.
  const [pending, setPending] = useState<CheckoutRemedyRefusal | null>(null);
  const [showSource, setShowSource] = useState(false);

  const availableAgents = agents?.filter((a) => a.available) ?? [];
  const canReformat = !!agentId && availableAgents.length > 0;

  const reformat = async (confirmation?: MissingEvidenceConfirmation) => {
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
          ...(confirmation ? { confirmation } : {}),
        },
        { onEvent: (ev) => setProgress((p) => reduceGenEvent(p, ev)) },
      );
      if (outcome.ok) {
        setPending(null);
        router.refresh();
      } else if (!outcome.cancelled) {
        if (outcome.refusal && confirmationFor(outcome.refusal)) {
          setPending(outcome.refusal);
        } else {
          setPending(null);
          setError(outcome.message);
        }
      }
    } finally {
      setRunning(false);
    }
  };

  const confirm = () => {
    const confirmation = pending ? confirmationFor(pending) : null;
    if (confirmation) void reformat(confirmation);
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
                onClick={() => void reformat()}
                disabled={running || !canReformat}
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
            ) : (
              // The refusal is the step, not a failed run to try again: a
              // plain reformat would meet it anew. The confirmation re-runs
              // the reformat, so it needs an Agent as the reformat does.
              <button
                onClick={confirm}
                disabled={running || !canReformat}
                className="flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {running ? (
                  <Loader2 className="size-3 animate-spin" />
                ) : (
                  <ShieldCheck className="size-3" />
                )}
                {running
                  ? GEN_PHASE_LABELS[progress.phase] ?? "Reformatting…"
                  : confirmMissingEvidenceLabel(trunk, pending.values.length)}
              </button>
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
