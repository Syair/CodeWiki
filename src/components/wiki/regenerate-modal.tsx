"use client";

import { useEffect, useTransition } from "react";
import { useRouter } from "next/navigation";
import { RefreshCw, AlertTriangle } from "lucide-react";
import { GEN_PHASE_LABELS } from "@/lib/wiki/gen-events";
import { useAgents, type Agent } from "./use-agents";
import { useGeneration } from "./use-generation";
import { GenerationProgress } from "./generation-progress";
import { AgentModelField } from "./agent-model-control";
import { ModalShell } from "./modal-shell";
import { pageFileLabel } from "@/lib/wiki/page-location";

type Props = {
  open: boolean;
  onClose: () => void;
  slug: string;
  title: string;
  currentSha: string;
  headSha: string | null;
};

/**
 * Per-page regen modal. Differs from GenerateModal in shape — the page
 * already has an identity (slug + title), so the form view is replaced with
 * a confirmation showing current `generated_at_sha` vs HEAD. Same generation
 * machinery underneath (useGeneration → /api/generate/page), just with
 * `overwriteSlug` set.
 */
export function RegenerateModal({
  open,
  onClose,
  slug,
  title,
  currentSha,
  headSha,
}: Props) {
  const router = useRouter();
  const [, startTransition] = useTransition();
  const { agents, agentId, setAgentId, model, setModel } = useAgents(open);
  const { progress, running, run, cancel, reset } = useGeneration();

  const closeAndReset = () => {
    if (running) return;
    reset();
    onClose();
  };

  // Abort streaming if the modal closes mid-flight.
  useEffect(() => {
    if (!open) cancel();
  }, [open, cancel]);

  const submit = () => {
    if (running || !agentId) return;
    void run({ agentId, ...(model ? { model } : {}), overwriteSlug: slug });
  };

  const finishAndRefresh = () => {
    reset();
    onClose();
    startTransition(() => {
      router.refresh();
    });
  };

  if (!open) return null;

  const availableAgents = agents?.filter((a) => a.available) ?? [];
  const showingConfirm = progress.phase === "idle";
  const showingProgress =
    progress.phase !== "idle" &&
    progress.phase !== "done" &&
    progress.phase !== "error";
  const showingDone = progress.phase === "done";
  const showingError = progress.phase === "error";
  const shaChanged = !!headSha && headSha !== currentSha;

  return (
    <ModalShell
      icon={<RefreshCw className="size-4 text-primary" />}
      title={
        <>
          <h2 className="truncate text-sm font-semibold">
            Regenerate &ldquo;{title}&rdquo;
          </h2>
          <p className="font-mono text-[10px] text-muted-foreground">
            {pageFileLabel(slug)}
          </p>
        </>
      }
      onClose={closeAndReset}
      closeDisabled={running}
      footerStatus={
        <>
          {showingConfirm &&
            (availableAgents.length === 0
              ? "No coding agents detected on PATH."
              : `Will overwrite this page using ${availableAgents.find((a) => a.id === agentId)?.name ?? agentId}.`)}
          {showingProgress && GEN_PHASE_LABELS[progress.phase]}
          {showingDone &&
            `Regenerated in ${progress.attempts} attempt${progress.attempts === 1 ? "" : "s"}.`}
          {showingError && "Regeneration failed."}
        </>
      }
      footerActions={
        <>
          {showingConfirm && (
            <>
              <button
                onClick={closeAndReset}
                className="rounded-md px-3 py-1.5 text-xs text-muted-foreground hover:text-foreground"
              >
                Cancel
              </button>
              <button
                onClick={submit}
                disabled={!agentId || availableAgents.length === 0}
                className="flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-50"
              >
                <RefreshCw className="size-3" />
                Regenerate page
              </button>
            </>
          )}

          {showingProgress && (
            <button
              onClick={() => {
                cancel();
                reset();
                onClose();
              }}
              className="rounded-md border border-border px-3 py-1.5 text-xs text-muted-foreground hover:bg-muted hover:text-foreground"
            >
              Cancel run
            </button>
          )}

          {showingDone && (
            <button
              onClick={finishAndRefresh}
              className="rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90"
            >
              Done — show new page
            </button>
          )}

          {showingError && (
            <>
              <button
                onClick={closeAndReset}
                className="rounded-md px-3 py-1.5 text-xs text-muted-foreground hover:text-foreground"
              >
                Close
              </button>
              <button
                onClick={submit}
                className="flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90"
              >
                <RefreshCw className="size-3" />
                Try again
              </button>
            </>
          )}
        </>
      }
    >
      {showingConfirm && (
        <ConfirmView
          slug={slug}
          currentSha={currentSha}
          headSha={headSha}
          shaChanged={shaChanged}
          agents={agents}
          agentId={agentId}
          setAgentId={setAgentId}
          model={model}
          setModel={setModel}
        />
      )}

      {(showingProgress || showingDone || showingError) && (
        <GenerationProgress progress={progress} />
      )}
    </ModalShell>
  );
}

function ConfirmView({
  slug,
  currentSha,
  headSha,
  shaChanged,
  agents,
  agentId,
  setAgentId,
  model,
  setModel,
}: {
  slug: string;
  currentSha: string;
  headSha: string | null;
  shaChanged: boolean;
  agents: Agent[] | null;
  agentId: string;
  setAgentId: (id: string) => void;
  model: string;
  setModel: (id: string) => void;
}) {
  return (
    <div className="space-y-5 p-5">
      <div className="rounded-md border border-border bg-muted/20 p-4">
        <p className="mb-2 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
          Code freshness
        </p>
        <dl className="space-y-1 text-xs">
          <div className="flex items-center justify-between gap-3">
            <dt className="text-muted-foreground">Page generated at</dt>
            <dd className="font-mono">{currentSha}</dd>
          </div>
          <div className="flex items-center justify-between gap-3">
            <dt className="text-muted-foreground">Current HEAD</dt>
            <dd
              className={`font-mono ${shaChanged ? "text-amber-700 dark:text-amber-400" : ""}`}
            >
              {headSha ?? <span className="text-muted-foreground">(not a git repo)</span>}
            </dd>
          </div>
        </dl>
        {shaChanged ? (
          <p className="mt-3 text-xs text-amber-800 dark:text-amber-300">
            Code has changed since this page was generated. Regenerating will read the current code and overwrite the page in place.
          </p>
        ) : (
          <p className="mt-3 text-xs text-muted-foreground">
            Page is at HEAD. Regenerating will re-run the agent against the same code — useful if you want a different framing or the prompt changed.
          </p>
        )}
      </div>

      <div className="flex items-start gap-2 rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-900 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-100">
        <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
        <span>
          <strong>Heads up:</strong> regeneration overwrites <code className="font-mono">{pageFileLabel(slug)}</code> on disk. If you&apos;ve hand-edited the page since generation, those edits will be lost.
        </span>
      </div>

      <div>
        <p className="mb-1.5 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
          Agent and model
        </p>
        <AgentModelField
          agents={agents}
          agentId={agentId}
          setAgentId={setAgentId}
          model={model}
          setModel={setModel}
        />
      </div>
    </div>
  );
}
