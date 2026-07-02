"use client";

import { useEffect, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { X, Loader2, Sparkles, RefreshCw } from "lucide-react";
import { PAGE_TYPES, type PageType } from "@/lib/wiki/schema";
import { GEN_PHASE_LABELS } from "@/lib/wiki/gen-events";
import { useAgents, type Agent } from "./use-agents";
import { useGeneration } from "./use-generation";
import { GenerationProgress } from "./generation-progress";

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
  const { agents, agentId, setAgentId, loadError } = useAgents(open);
  const { progress, running, run, cancel, reset } = useGeneration();

  // Esc closes when not running.
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !running) onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open, running, onClose]);

  // Abort streaming if the modal closes mid-flight.
  useEffect(() => {
    if (!open) cancel();
  }, [open, cancel]);

  const submit = () => {
    if (running || !agentId || !topic.trim()) return;
    void run({
      agentId,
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
    <>
      <div
        className="fixed inset-0 z-40 bg-black/50"
        onClick={() => {
          if (!running) onClose();
        }}
      />
      <div className="fixed inset-0 z-50 flex items-center justify-center p-6">
        <div className="flex max-h-[85vh] w-full max-w-2xl flex-col overflow-hidden rounded-xl border border-border bg-background shadow-2xl">
          <header className="flex items-center gap-3 border-b border-border bg-muted/30 px-5 py-3">
            <Sparkles className="size-4 text-primary" />
            <h2 className="flex-1 text-sm font-semibold">Generate a page</h2>
            <button
              className="rounded p-1 hover:bg-muted disabled:cursor-not-allowed disabled:opacity-40"
              onClick={onClose}
              disabled={running}
              aria-label="Close"
            >
              <X className="size-4 text-muted-foreground" />
            </button>
          </header>

          <div className="flex-1 overflow-y-auto">
            {showingForm && (
              <>
                <FormView
                  agents={agents}
                  availableAgents={availableAgents}
                  agentId={agentId}
                  setAgentId={setAgentId}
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
          </div>

          <footer className="flex items-center justify-between gap-3 border-t border-border bg-muted/20 px-5 py-3">
            <p className="text-[11px] text-muted-foreground">
              {showingForm &&
                (availableAgents.length === 0
                  ? "No coding agents detected on PATH."
                  : `Will run ${availableAgents.find((a) => a.id === agentId)?.name ?? agentId} in the current project's working directory.`)}
              {showingProgress && GEN_PHASE_LABELS[progress.phase]}
              {showingDone &&
                `Generated in ${progress.result?.attempts ?? 1} attempt${(progress.result?.attempts ?? 1) === 1 ? "" : "s"}.`}
              {showingError && "Generation failed."}
            </p>

            <div className="flex gap-2">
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
            </div>
          </footer>
        </div>
      </div>
    </>
  );
}

function FormView({
  agents,
  availableAgents,
  agentId,
  setAgentId,
  topic,
  setTopic,
  pageType,
  setPageType,
}: {
  agents: Agent[] | null;
  availableAgents: Agent[];
  agentId: string;
  setAgentId: (v: string) => void;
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
        label="Agent"
        hint="Detected coding-agent CLIs on your PATH."
      >
        {agents === null ? (
          <div className="flex items-center gap-2 px-1 py-2 text-xs text-muted-foreground">
            <Loader2 className="size-3.5 animate-spin" />
            Detecting…
          </div>
        ) : agents.length === 0 ? (
          <p className="rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-900 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-100">
            No agents found. Install <code>claude</code> or <code>codex</code> and refresh.
          </p>
        ) : (
          <ul className="space-y-1.5">
            {agents.map((a) => {
              const selected = a.id === agentId;
              return (
                <li key={a.id}>
                  <button
                    type="button"
                    onClick={() => a.available && setAgentId(a.id)}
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
        )}
      </Field>

      {availableAgents.length === 0 && agents !== null && agents.length > 0 && (
        <p className="text-[11px] text-amber-700 dark:text-amber-400">
          None of the detected entries are currently executable.
        </p>
      )}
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
