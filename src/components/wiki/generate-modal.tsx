"use client";

import { useEffect, useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import {
  X,
  Loader2,
  AlertCircle,
  CheckCircle2,
  Sparkles,
  Terminal,
  RefreshCw,
} from "lucide-react";
import { PAGE_TYPES, type PageType } from "@/lib/wiki/schema";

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

type SseEvent =
  | { kind: "start"; agentId: string; topic: string; generatedAtSha: string }
  | { kind: "phase"; phase: string; code?: number | null }
  | { kind: "agent-stdout"; data: string }
  | { kind: "agent-stderr"; data: string }
  | { kind: "validation-error"; attempt: number; errors: string[] }
  | { kind: "cancelled" }
  | {
      kind: "done";
      slug: string;
      path: string;
      attempts: number;
      url: string;
      autoFiledUnder?: { title: string; slug: string } | null;
    }
  | {
      kind: "error";
      phase: string;
      message?: string;
      errors?: string[];
      preserved_source?: string | null;
    };

type GenState = {
  phase: Phase;
  stdout: string;
  validationErrors: string[];
  attempts: number;
  result?: {
    slug: string;
    url: string;
    attempts: number;
    autoFiledUnder?: { title: string; slug: string } | null;
  };
  errorMessage?: string;
};

const PHASE_LABELS: Record<Phase, string> = {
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

const INITIAL: GenState = {
  phase: "idle",
  stdout: "",
  validationErrors: [],
  attempts: 1,
};

export function GenerateModal({
  open,
  onClose,
}: {
  open: boolean;
  onClose: () => void;
}) {
  const router = useRouter();
  const [, startTransition] = useTransition();
  const [agents, setAgents] = useState<Agent[] | null>(null);
  const [agentId, setAgentId] = useState<string>("");
  const [topic, setTopic] = useState("");
  const [pageType, setPageType] = useState<PageType | "">("");
  const [running, setRunning] = useState(false);
  const [state, setState] = useState<GenState>(INITIAL);
  const abortRef = useRef<AbortController | null>(null);
  const stdoutRef = useRef<HTMLPreElement>(null);

  // Load agents when modal opens.
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    fetch("/api/agents", { cache: "no-store" })
      .then((r) => r.json() as Promise<{ agents: Agent[] }>)
      .then((d) => {
        if (cancelled) return;
        setAgents(d.agents);
        const first = d.agents.find((a) => a.available);
        if (first) setAgentId(first.id);
      })
      .catch((err) => {
        if (!cancelled) {
          setAgents([]);
          setState((s) => ({
            ...s,
            phase: "error",
            errorMessage: `Could not load agents: ${String(err)}`,
          }));
        }
      });
    return () => {
      cancelled = true;
    };
  }, [open]);

  // Esc closes when not running.
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !running) onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open, running, onClose]);

  // Auto-scroll stdout pre.
  useEffect(() => {
    if (stdoutRef.current) {
      stdoutRef.current.scrollTop = stdoutRef.current.scrollHeight;
    }
  }, [state.stdout]);

  // Abort streaming if the modal closes mid-flight.
  useEffect(() => {
    if (!open && abortRef.current) {
      abortRef.current.abort();
      abortRef.current = null;
    }
  }, [open]);

  const reset = () => {
    setState(INITIAL);
    setRunning(false);
  };

  const submit = async () => {
    if (running) return;
    if (!agentId) return;
    if (!topic.trim()) return;

    reset();
    setRunning(true);
    setState((s) => ({ ...s, phase: "spawning" }));
    const controller = new AbortController();
    abortRef.current = controller;

    try {
      const res = await fetch("/api/generate/page", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          agentId,
          topic: topic.trim(),
          ...(pageType ? { type: pageType } : {}),
        }),
        signal: controller.signal,
      });
      if (!res.ok) {
        const message = await res.text();
        setState((s) => ({ ...s, phase: "error", errorMessage: message }));
        return;
      }
      if (!res.body) {
        setState((s) => ({
          ...s,
          phase: "error",
          errorMessage: "Server returned no body",
        }));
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
            handleEvent(JSON.parse(line) as SseEvent);
          } catch {
            // ignore malformed
          }
        }
      }
    } catch (err) {
      if ((err as Error).name === "AbortError") return;
      setState((s) => ({
        ...s,
        phase: "error",
        errorMessage: err instanceof Error ? err.message : String(err),
      }));
    } finally {
      setRunning(false);
      abortRef.current = null;
    }
  };

  const handleEvent = (event: SseEvent) => {
    setState((s) => {
      switch (event.kind) {
        case "start":
          return { ...s, phase: "spawning" };
        case "phase": {
          const p = event.phase as Phase;
          return {
            ...s,
            phase: ([
              "spawning",
              "agent-running",
              "agent-exited",
              "extracting",
              "validating",
              "writing",
            ] as Phase[]).includes(p)
              ? p
              : s.phase,
          };
        }
        case "agent-stdout":
          return {
            ...s,
            stdout: s.stdout + event.data,
            phase: "agent-running",
          };
        case "agent-stderr":
          return { ...s, stdout: s.stdout + event.data };
        case "validation-error":
          return {
            ...s,
            validationErrors: event.errors,
            attempts: event.attempt + 1,
            stdout: s.stdout + `\n--- retry ${event.attempt + 1} ---\n`,
          };
        case "cancelled":
          return {
            ...s,
            phase: "idle",
            stdout: "",
            validationErrors: [],
          };
        case "done":
          return {
            ...s,
            phase: "done",
            result: {
              slug: event.slug,
              url: event.url,
              attempts: event.attempts,
              autoFiledUnder: event.autoFiledUnder ?? null,
            },
            attempts: event.attempts,
          };
        case "error":
          return {
            ...s,
            phase: "error",
            errorMessage:
              event.message ||
              (event.errors && event.errors.length > 0
                ? event.errors.join("; ")
                : `Failed in phase ${event.phase}`),
            validationErrors: event.errors ?? s.validationErrors,
          };
        default:
          return s;
      }
    });
  };

  const openResult = () => {
    if (!state.result) return;
    const url = state.result.url;
    onClose();
    // Refresh layout so the new page shows up in the sidebar before navigating.
    startTransition(() => {
      router.refresh();
      router.push(url);
    });
  };

  if (!open) return null;

  const availableAgents = agents?.filter((a) => a.available) ?? [];
  const showingForm = state.phase === "idle";
  const showingProgress =
    state.phase !== "idle" && state.phase !== "done" && state.phase !== "error";
  const showingDone = state.phase === "done";
  const showingError = state.phase === "error";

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
            )}

            {(showingProgress || showingDone || showingError) && (
              <ProgressView
                state={state}
                stdoutRef={stdoutRef}
              />
            )}
          </div>

          <footer className="flex items-center justify-between gap-3 border-t border-border bg-muted/20 px-5 py-3">
            <p className="text-[11px] text-muted-foreground">
              {showingForm &&
                (availableAgents.length === 0
                  ? "No coding agents detected on PATH."
                  : `Will run ${availableAgents.find((a) => a.id === agentId)?.name ?? agentId} in the current project's working directory.`)}
              {showingProgress && PHASE_LABELS[state.phase]}
              {showingDone &&
                `Generated in ${state.result?.attempts ?? 1} attempt${(state.result?.attempts ?? 1) === 1 ? "" : "s"}.`}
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
                    abortRef.current?.abort();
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

function ProgressView({
  state,
  stdoutRef,
}: {
  state: GenState;
  stdoutRef: React.RefObject<HTMLPreElement | null>;
}) {
  const isError = state.phase === "error";
  const isDone = state.phase === "done";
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
            {PHASE_LABELS[state.phase]}
          </p>
          {state.errorMessage && (
            <p className="mt-1 text-xs text-red-800 dark:text-red-200">
              {state.errorMessage}
            </p>
          )}
          {state.result && (
            <p className="mt-1 truncate font-mono text-xs text-emerald-800 dark:text-emerald-200">
              {state.result.url}
            </p>
          )}
          {isDone &&
            (state.result?.autoFiledUnder ? (
              <p className="mt-1 text-xs text-emerald-800 dark:text-emerald-200">
                Filed under <strong>{state.result.autoFiledUnder.title}</strong>.
                Move it anytime from <strong>Consolidate</strong>.
              </p>
            ) : (
              <p className="mt-1 text-xs text-muted-foreground">
                Added as a top-level page. Run <strong>Consolidate</strong> to
                file it under a related page.
              </p>
            ))}
          {state.validationErrors.length > 0 && !isDone && (
            <ul className="mt-2 space-y-0.5 text-xs">
              {state.validationErrors.map((e, i) => (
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
          {state.stdout || (
            <span className="text-muted-foreground">
              Waiting for output…
            </span>
          )}
        </pre>
      </div>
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
