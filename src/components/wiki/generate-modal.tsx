"use client";

import { useEffect, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Sparkles, RefreshCw } from "lucide-react";
import { PAGE_TYPES, type PageType } from "@/lib/wiki/page/schema";
import { GEN_PHASE_LABELS } from "@/lib/wiki/generate/gen-events";
import { useAgents, type Agent } from "./use-agents";
import { useGeneration } from "./use-generation";
import { GenerationProgress } from "./generation-progress";
import { AgentModelField } from "./agent-model-control";
import { ModalShell } from "./modal-shell";

export function GenerateModal({
  open,
  onClose,
}: {
  open: boolean;
  onClose: () => void;
}) {
  const router = useRouter();
  const [, startTransition] = useTransition();
  const [topic, setTopic] = useState("");
  const [pageType, setPageType] = useState<PageType | "">("");
  const {
    agents,
    agentId,
    setAgentId,
    model,
    setModel,
    effort,
    setEffort,
    loadError,
  } = useAgents({ profile: "generation", enabled: open });
  const { progress, running, run, cancel, reset } = useGeneration();

  // Abort streaming if the modal closes mid-flight.
  useEffect(() => {
    if (!open) cancel();
  }, [open, cancel]);

  const submit = () => {
    if (running || !agentId || !topic.trim()) return;
    void run({
      agentId,
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
      topic: topic.trim(),
      ...(pageType ? { type: pageType } : {}),
    });
  };

  const openResult = () => {
    if (!progress.result) return;
    const url = progress.result.url;
    onClose();
    // Refresh layout so the new page shows up in the sidebar before navigating.
    startTransition(() => {
      router.refresh();
      router.push(url);
    });
  };

  if (!open) return null;

  const availableAgents = agents?.filter((a) => a.available) ?? [];
  const showingForm = progress.phase === "idle";
  const showingProgress =
    progress.phase !== "idle" &&
    progress.phase !== "done" &&
    progress.phase !== "error";
  const showingDone = progress.phase === "done";
  const showingError = progress.phase === "error";

  return (
    <ModalShell
      icon={<Sparkles className="size-4 text-primary" />}
      title={<h2 className="text-sm font-semibold">Generate a page</h2>}
      onClose={onClose}
      closeDisabled={running}
      footerStatus={
        <>
          {showingForm &&
            (availableAgents.length === 0
              ? "No coding agents detected on PATH."
              : `Will run ${availableAgents.find((a) => a.id === agentId)?.name ?? agentId} in the current project's working directory.`)}
          {showingProgress && GEN_PHASE_LABELS[progress.phase]}
          {showingDone &&
            `Generated in ${progress.result?.attempts ?? 1} attempt${(progress.result?.attempts ?? 1) === 1 ? "" : "s"}.`}
          {showingError && "Generation failed."}
        </>
      }
      footerActions={
        <>
          {showingForm && (
            <>
              <button
                onClick={onClose}
                className="rounded-md px-3 py-1.5 text-xs text-muted-foreground hover:text-foreground"
              >
                Cancel
              </button>
              <button
                onClick={submit}
                disabled={
                  !agentId ||
                  !topic.trim() ||
                  availableAgents.length === 0
                }
                className="flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-50"
              >
                <Sparkles className="size-3" />
                Generate
              </button>
            </>
          )}

          {showingProgress && (
            <button
              onClick={() => {
                cancel();
                onClose();
              }}
              className="rounded-md border border-border px-3 py-1.5 text-xs text-muted-foreground hover:bg-muted hover:text-foreground"
            >
              Cancel run
            </button>
          )}

          {showingDone && (
            <>
              <button
                onClick={reset}
                className="flex items-center gap-1.5 rounded-md border border-border px-3 py-1.5 text-xs hover:bg-muted"
              >
                <RefreshCw className="size-3" />
                Generate another
              </button>
              <button
                onClick={openResult}
                className="rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90"
              >
                Open page →
              </button>
            </>
          )}

          {showingError && (
            <>
              <button
                onClick={onClose}
                className="rounded-md px-3 py-1.5 text-xs text-muted-foreground hover:text-foreground"
              >
                Close
              </button>
              <button
                onClick={reset}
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
      {showingForm && (
        <>
          <FormView
            agents={agents}
            agentId={agentId}
            setAgentId={setAgentId}
            model={model}
            setModel={setModel}
            effort={effort}
            setEffort={setEffort}
            topic={topic}
            setTopic={setTopic}
            pageType={pageType}
            setPageType={setPageType}
          />
          {loadError && (
            <p className="px-5 pb-4 text-xs text-red-700 dark:text-red-300">
              {loadError}
            </p>
          )}
        </>
      )}

      {(showingProgress || showingDone || showingError) && (
        <GenerationProgress
          progress={progress}
          doneExtra={
            <>
              {progress.result && (
                <p className="mt-1 truncate font-mono text-xs text-emerald-800 dark:text-emerald-200">
                  {progress.result.url}
                </p>
              )}
              {progress.result?.autoFiledUnder ? (
                <p className="mt-1 text-xs text-emerald-800 dark:text-emerald-200">
                  Filed under{" "}
                  <strong>{progress.result.autoFiledUnder.title}</strong>.
                  Move it anytime from <strong>Consolidate</strong>.
                </p>
              ) : (
                <p className="mt-1 text-xs text-muted-foreground">
                  Added as a top-level page. Run <strong>Consolidate</strong>{" "}
                  to file it under a related page.
                </p>
              )}
            </>
          }
        />
      )}
    </ModalShell>
  );
}

function FormView({
  agents,
  agentId,
  setAgentId,
  model,
  setModel,
  effort,
  setEffort,
  topic,
  setTopic,
  pageType,
  setPageType,
}: {
  agents: Agent[] | null;
  agentId: string;
  setAgentId: (v: string) => void;
  model: string;
  setModel: (v: string) => void;
  effort: string;
  setEffort: (v: string) => void;
  topic: string;
  setTopic: (v: string) => void;
  pageType: PageType | "";
  setPageType: (v: PageType | "") => void;
}) {
  return (
    <div className="space-y-5 p-5">
      <Field
        label="Topic"
        hint="What should the page document? A flow, a module, a concept."
      >
        <textarea
          autoFocus
          rows={3}
          value={topic}
          onChange={(e) => setTopic(e.target.value)}
          placeholder="e.g. How the multi-project switcher persists state across processes"
          className="w-full resize-none rounded-md border border-border bg-background px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-ring/40"
        />
      </Field>

      <Field
        label="Page type"
        hint="Leave on Auto to let the agent decide."
      >
        <select
          value={pageType}
          onChange={(e) => setPageType(e.target.value as PageType | "")}
          className="w-full rounded-md border border-border bg-background px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-ring/40"
        >
          <option value="">Auto (agent decides)</option>
          {PAGE_TYPES.map((t) => (
            <option key={t} value={t}>
              {t[0].toUpperCase() + t.slice(1)}
            </option>
          ))}
        </select>
      </Field>

      <Field
        label="Page writing profile"
        hint="This profile is snapshotted when generation starts."
      >
        <AgentModelField
          agents={agents}
          agentId={agentId}
          setAgentId={setAgentId}
          model={model}
          setModel={setModel}
          effort={effort}
          setEffort={setEffort}
        />
      </Field>
    </div>
  );
}

function Field({
  label,
  hint,
  children,
}: {
  label: string;
  hint?: string;
  children: React.ReactNode;
}) {
  return (
    <div>
      <label className="mb-1 block text-xs font-medium">{label}</label>
      {hint && (
        <p className="mb-1.5 text-[11px] text-muted-foreground">{hint}</p>
      )}
      {children}
    </div>
  );
}
