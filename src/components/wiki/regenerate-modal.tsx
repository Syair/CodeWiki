"use client";

import { useEffect, useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import {
  X,
  Loader2,
  AlertCircle,
  CheckCircle2,
  RefreshCw,
  Terminal,
  AlertTriangle,
} from "lucide-react";

type Agent = {
  id: string;
  name: string;
  binary: string;
  available: boolean;
  path?: string | null;
  version?: string | null;
};

type Phase =
  | "idle"
  | "spawning"
  | "agent-running"
  | "agent-exited"
  | "extracting"
  | "validating"
  | "writing"
  | "done"
  | "error";

const PHASE_LABEL: Record<Phase, string> = {
  idle: "Idle",
  spawning: "Spawning agent…",
  "agent-running": "Agent is reading the codebase…",
  "agent-exited": "Agent finished, parsing output…",
  extracting: "Extracting MDX…",
  validating: "Validating components & frontmatter…",
  writing: "Writing page to disk…",
  done: "Done",
  error: "Error",
};

type SseEvent =
  | { kind: "start"; agentId: string }
  | { kind: "phase"; phase: string; code?: number | null }
  | { kind: "agent-stdout"; data: string }
  | { kind: "agent-stderr"; data: string }
  | { kind: "validation-error"; attempt: number; errors: string[] }
  | { kind: "cancelled" }
  | { kind: "done"; slug: string; url: string; attempts: number }
  | { kind: "error"; phase: string; message?: string; errors?: string[] };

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
 * a confirmation showing current `generated_at_sha` vs HEAD. Same SSE
 * pipeline underneath since /api/generate/page is the same route, just with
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
  const [agents, setAgents] = useState<Agent[] | null>(null);
  const [agentId, setAgentId] = useState<string>("");
  const [phase, setPhase] = useState<Phase>("idle");
  const [stdout, setStdout] = useState("");
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [validationErrors, setValidationErrors] = useState<string[]>([]);
  const [attempts, setAttempts] = useState(1);
  const [running, setRunning] = useState(false);
  const abortRef = useRef<AbortController | null>(null);
  const stdoutRef = useRef<HTMLPreElement>(null);

  // Load agents on open.
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    void fetch("/api/agents", { cache: "no-store" })
      .then((r) => r.json() as Promise<{ agents: Agent[] }>)
      .then((d) => {
        if (cancelled) return;
        setAgents(d.agents);
        const first = d.agents.find((a) => a.available);
        if (first) setAgentId(first.id);
      })
      .catch(() => {
        if (!cancelled) setAgents([]);
      });
    return () => {
      cancelled = true;
    };
  }, [open]);

  const resetRunState = () => {
    setPhase("idle");
    setStdout("");
    setErrorMessage(null);
    setValidationErrors([]);
    setAttempts(1);
  };

  const closeAndReset = () => {
    if (running) return;
    resetRunState();
    onClose();
  };

  // Esc closes when not running.
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !running) closeAndReset();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, running]);

  // Auto-scroll stdout pre.
  useEffect(() => {
    if (stdoutRef.current) {
      stdoutRef.current.scrollTop = stdoutRef.current.scrollHeight;
    }
  }, [stdout]);

  // Abort streaming if the modal closes mid-flight.
  useEffect(() => {
    if (!open && abortRef.current) {
      abortRef.current.abort();
      abortRef.current = null;
    }
  }, [open]);

  const submit = async () => {
    if (running || !agentId) return;
    setPhase("spawning");
    setStdout("");
    setErrorMessage(null);
    setValidationErrors([]);
    setAttempts(1);
    setRunning(true);

    const controller = new AbortController();
    abortRef.current = controller;

    try {
      const res = await fetch("/api/generate/page", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          agentId,
          overwriteSlug: slug,
        }),
        signal: controller.signal,
      });
      if (!res.ok) {
        setPhase("error");
        setErrorMessage(await res.text());
        return;
      }
      if (!res.body) {
        setPhase("error");
        setErrorMessage("Server returned no body");
        return;
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const frames = buffer.split("\n\n");
        buffer = frames.pop() ?? "";
        for (const frame of frames) {
          const line = frame.startsWith("data: ") ? frame.slice(6) : frame;
          if (!line.trim()) continue;
          try {
            handle(JSON.parse(line) as SseEvent);
          } catch {
            // skip malformed
          }
        }
      }
    } catch (err) {
      if ((err as Error).name === "AbortError") return;
      setPhase("error");
      setErrorMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setRunning(false);
      abortRef.current = null;
    }
  };

  const handle = (event: SseEvent) => {
    switch (event.kind) {
      case "phase": {
        const p = event.phase as Phase;
        if (
          ["spawning", "agent-running", "agent-exited", "extracting", "validating", "writing"].includes(p)
        ) {
          setPhase(p);
        }
        break;
      }
      case "agent-stdout":
        setStdout((s) => s + event.data);
        setPhase("agent-running");
        break;
      case "agent-stderr":
        setStdout((s) => s + event.data);
        break;
      case "validation-error":
        setValidationErrors(event.errors);
        setAttempts(event.attempt + 1);
        setStdout((s) => s + `\n--- retry ${event.attempt + 1} ---\n`);
        break;
      case "cancelled":
        resetRunState();
        break;
      case "done":
        setPhase("done");
        setAttempts(event.attempts);
        break;
      case "error":
        setPhase("error");
        setErrorMessage(
          event.message ||
            (event.errors && event.errors.length > 0
              ? event.errors.join("; ")
              : `Failed in phase ${event.phase}`),
        );
        setValidationErrors(event.errors ?? []);
        break;
      default:
        break;
    }
  };

  const finishAndRefresh = () => {
    resetRunState();
    onClose();
    startTransition(() => {
      router.refresh();
    });
  };

  if (!open) return null;

  const availableAgents = agents?.filter((a) => a.available) ?? [];
  const showingConfirm = phase === "idle";
  const showingProgress =
    phase !== "idle" && phase !== "done" && phase !== "error";
  const showingDone = phase === "done";
  const showingError = phase === "error";
  const shaChanged = !!headSha && headSha !== currentSha;

  return (
    <>
      <div
        className="fixed inset-0 z-40 bg-black/50"
        onClick={closeAndReset}
      />
      <div className="fixed inset-0 z-50 flex items-center justify-center p-6">
        <div className="flex max-h-[85vh] w-full max-w-2xl flex-col overflow-hidden rounded-xl border border-border bg-background shadow-2xl">
          <header className="flex items-center gap-3 border-b border-border bg-muted/30 px-5 py-3">
            <RefreshCw className="size-4 text-primary" />
            <div className="min-w-0 flex-1">
              <h2 className="truncate text-sm font-semibold">
                Regenerate &ldquo;{title}&rdquo;
              </h2>
              <p className="font-mono text-[10px] text-muted-foreground">
                .codewiki/{slug}.mdx
              </p>
            </div>
            <button
              className="rounded p-1 hover:bg-muted disabled:cursor-not-allowed disabled:opacity-40"
              onClick={closeAndReset}
              disabled={running}
              aria-label="Close"
            >
              <X className="size-4 text-muted-foreground" />
            </button>
          </header>

          <div className="flex-1 overflow-y-auto">
            {showingConfirm && (
              <ConfirmView
                slug={slug}
                currentSha={currentSha}
                headSha={headSha}
                shaChanged={shaChanged}
                agents={agents}
                availableAgents={availableAgents}
                agentId={agentId}
                setAgentId={setAgentId}
              />
            )}

            {(showingProgress || showingDone || showingError) && (
              <ProgressView
                phase={phase}
                stdout={stdout}
                attempts={attempts}
                errorMessage={errorMessage}
                validationErrors={validationErrors}
                stdoutRef={stdoutRef}
              />
            )}
          </div>

          <footer className="flex items-center justify-between gap-3 border-t border-border bg-muted/20 px-5 py-3">
            <p className="text-[11px] text-muted-foreground">
              {showingConfirm &&
                (availableAgents.length === 0
                  ? "No coding agents detected on PATH."
                  : `Will overwrite this page using ${availableAgents.find((a) => a.id === agentId)?.name ?? agentId}.`)}
              {showingProgress && PHASE_LABEL[phase]}
              {showingDone &&
                `Regenerated in ${attempts} attempt${attempts === 1 ? "" : "s"}.`}
              {showingError && "Regeneration failed."}
            </p>

            <div className="flex gap-2">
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
                    abortRef.current?.abort();
                    setRunning(false);
                    abortRef.current = null;
                    resetRunState();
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
            </div>
          </footer>
        </div>
      </div>
    </>
  );
}

function ConfirmView({
  slug,
  currentSha,
  headSha,
  shaChanged,
  agents,
  availableAgents,
  agentId,
  setAgentId,
}: {
  slug: string;
  currentSha: string;
  headSha: string | null;
  shaChanged: boolean;
  agents: Agent[] | null;
  availableAgents: Agent[];
  agentId: string;
  setAgentId: (id: string) => void;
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
          <strong>Heads up:</strong> regeneration overwrites <code className="font-mono">.codewiki/{slug}.mdx</code> on disk. If you&apos;ve hand-edited the page since generation, those edits will be lost.
        </span>
      </div>

      <div>
        <p className="mb-1.5 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
          Agent
        </p>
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

        {availableAgents.length === 0 && agents !== null && agents.length > 0 && (
          <p className="mt-2 text-[11px] text-amber-700 dark:text-amber-400">
            None of the detected entries are currently executable.
          </p>
        )}
      </div>
    </div>
  );
}

function ProgressView({
  phase,
  stdout,
  attempts,
  errorMessage,
  validationErrors,
  stdoutRef,
}: {
  phase: Phase;
  stdout: string;
  attempts: number;
  errorMessage: string | null;
  validationErrors: string[];
  stdoutRef: React.RefObject<HTMLPreElement | null>;
}) {
  const isError = phase === "error";
  const isDone = phase === "done";
  return (
    <div className="space-y-4 p-5">
      <div
        className={`flex items-start gap-3 rounded-md border px-3 py-2 ${
          isError
            ? "border-red-300 bg-red-50 dark:border-red-900 dark:bg-red-950/40"
            : isDone
              ? "border-emerald-300 bg-emerald-50 dark:border-emerald-900 dark:bg-emerald-950/40"
              : "border-border bg-muted/30"
        }`}
      >
        <span className="mt-0.5">
          {isError ? (
            <AlertCircle className="size-4 text-red-600 dark:text-red-400" />
          ) : isDone ? (
            <CheckCircle2 className="size-4 text-emerald-600 dark:text-emerald-400" />
          ) : (
            <Loader2 className="size-4 animate-spin text-muted-foreground" />
          )}
        </span>
        <div className="min-w-0 flex-1 text-sm">
          <p
            className={
              isError
                ? "font-medium text-red-900 dark:text-red-100"
                : isDone
                  ? "font-medium text-emerald-900 dark:text-emerald-100"
                  : "font-medium"
            }
          >
            {PHASE_LABEL[phase]}
            {attempts > 1 && (
              <span className="ml-2 text-xs text-muted-foreground">
                (attempt {attempts})
              </span>
            )}
          </p>
          {errorMessage && (
            <p className="mt-1 text-xs text-red-800 dark:text-red-200">
              {errorMessage}
            </p>
          )}
          {validationErrors.length > 0 && !isDone && (
            <ul className="mt-2 space-y-0.5 text-xs">
              {validationErrors.map((e, i) => (
                <li key={i} className="text-amber-800 dark:text-amber-200">
                  · {e}
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>

      <div>
        <p className="mb-1.5 flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
          <Terminal className="size-3" />
          Agent output
        </p>
        <pre
          ref={stdoutRef}
          className="h-64 overflow-y-auto rounded-md border border-border bg-muted/30 p-3 font-mono text-[11px] leading-relaxed text-foreground/80"
        >
          {stdout || (
            <span className="text-muted-foreground">Waiting for output…</span>
          )}
        </pre>
      </div>
    </div>
  );
}
