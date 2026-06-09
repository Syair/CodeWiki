/**
 * Reusable per-page generation pipeline. Extracted from the original
 * `/api/generate/page` route so it can be driven from both:
 *
 *   - the HTTP route (one page from the New-page modal, or regen from the
 *     reader)
 *   - the outline-pass batch runner (many pages in parallel)
 *
 * The function does not know about SSE — it surfaces phase changes via a
 * caller-supplied `onEvent` callback. The HTTP route adapts those into
 * `data:` frames; the batch runner pipes them into per-page state updates.
 *
 * Validation discipline (one retry on validation failure) is preserved per
 * ADR-0007. Slug resolution + atomic write happens here; the route layer
 * stays thin.
 */

import { invokeAgent, type AgentStatus } from "@/lib/agents";
import { buildPagePrompt } from "@/lib/wiki/prompts";
import { extractMdx } from "@/lib/wiki/extract";
import { validateComponents } from "@/lib/wiki/validate";
import { compilePage } from "@/lib/wiki/render";
import { resolveSlug, writePage } from "@/lib/wiki/write";
import { captureReferenceHashes } from "@/lib/drift";
import { isValidSlug } from "@/lib/wiki/read";
import type { PageType } from "@/lib/wiki/schema";
import { exec as execCb } from "node:child_process";
import { promisify } from "node:util";
import type { ChildProcess } from "node:child_process";

const exec = promisify(execCb);

/**
 * Thrown when the agent child exits because we sent it SIGTERM in response
 * to an abort signal. Separate from a real failure so callers can map it
 * to a "Cancelled" UI state instead of an error.
 */
export class CancelledError extends Error {
  constructor(message = "Cancelled") {
    super(message);
    this.name = "CancelledError";
  }
}

export type GenEvent =
  | { kind: "start"; agentId: string; agentVersion?: string | null; topic: string; type: PageType | null; cwd: string; generatedAtSha: string; overwriteSlug?: string }
  | { kind: "phase"; phase: GenPhase; code?: number | null }
  | { kind: "agent-stdout"; data: string }
  | { kind: "agent-stderr"; data: string }
  | { kind: "validation-error"; attempt: number; errors: string[] }
  | { kind: "cancelled" }
  | { kind: "done"; slug: string; path: string; attempts: number; url: string }
  | { kind: "error"; phase: string; message?: string; errors?: string[]; preserved_source?: string | null };

export type GenPhase =
  | "spawning"
  | "agent-running"
  | "agent-exited"
  | "extracting"
  | "validating"
  | "writing";

export type GenerateResult =
  | { ok: true; slug: string; path: string; url: string; attempts: number }
  | { ok: false; phase: string; errors: string[]; attempts: number; message?: string };

export type GenerateOptions = {
  agent: AgentStatus;
  topic: string;
  type?: PageType | null;
  cwd: string;
  /** If set, regen-in-place: skip resolveSlug, overwrite the existing page. */
  overwriteSlug?: string;
  /** Optional override for the SHA stamp (rare; defaults to git HEAD in cwd). */
  generatedAtSha?: string;
  /** Optional override for the ISO timestamp (rare; defaults to now). */
  generatedAt?: string;
  /** Abort signal to cancel mid-run. Spawned children are killed. */
  abortSignal?: AbortSignal;
  /** Optional hook to observe the spawned child (e.g. for tracking). */
  onChild?: (child: ChildProcess) => void;
  /** Event callback for progress/log/done/error. Always called sequentially. */
  onEvent?: (event: GenEvent) => void;
};

async function getHeadSha(cwd: string): Promise<string> {
  try {
    const { stdout } = await exec("git rev-parse --short HEAD", { cwd });
    return stdout.trim();
  } catch {
    return "unknown";
  }
}

function collectStdout(
  child: ChildProcess,
  abort: AbortSignal | undefined,
  onChunk: (chunk: string) => void,
): Promise<{ stdout: string; stderr: string; code: number | null }> {
  return new Promise((resolve, reject) => {
    let stdout = "";
    let stderr = "";
    const onAbort = () => {
      try {
        child.kill("SIGTERM");
      } catch {
        // already dead
      }
    };
    if (abort) {
      if (abort.aborted) onAbort();
      else abort.addEventListener("abort", onAbort, { once: true });
    }
    child.stdout?.on("data", (b: Buffer) => {
      const s = b.toString("utf8");
      stdout += s;
      onChunk(s);
    });
    child.stderr?.on("data", (b: Buffer) => {
      stderr += b.toString("utf8");
    });
    child.on("error", (err) => {
      if (abort) abort.removeEventListener("abort", onAbort);
      reject(err);
    });
    child.on("close", (code) => {
      if (abort) abort.removeEventListener("abort", onAbort);
      resolve({ stdout, stderr, code });
    });
  });
}

export async function generatePage(opts: GenerateOptions): Promise<GenerateResult> {
  const { agent, topic, cwd, abortSignal, onEvent } = opts;
  const emit = (e: GenEvent) => onEvent?.(e);

  if (opts.overwriteSlug && !isValidSlug(opts.overwriteSlug)) {
    return {
      ok: false,
      phase: "validation",
      errors: [`Invalid overwriteSlug "${opts.overwriteSlug}"`],
      attempts: 0,
    };
  }

  const generatedAtSha = opts.generatedAtSha ?? (await getHeadSha(cwd));
  const generatedAt = opts.generatedAt ?? new Date().toISOString();
  const type = opts.type ?? null;

  emit({
    kind: "start",
    agentId: agent.id,
    agentVersion: agent.version,
    topic,
    type,
    cwd,
    generatedAtSha,
    ...(opts.overwriteSlug ? { overwriteSlug: opts.overwriteSlug } : {}),
  });

  const runOnce = async (
    prompt: string,
  ): Promise<{ source: string | null; rawStdout: string; code: number | null }> => {
    emit({ kind: "phase", phase: "spawning" });
    const child = invokeAgent(agent, prompt, { cwd });
    opts.onChild?.(child);
    const { stdout, stderr, code } = await collectStdout(child, abortSignal, (chunk) => {
      emit({ kind: "agent-stdout", data: chunk });
    });
    if (stderr) emit({ kind: "agent-stderr", data: stderr });
    emit({ kind: "phase", phase: "agent-exited", code });
    if (code !== 0) {
      // Exit 143 (= 128 + SIGTERM) is the signal we send when we cancel.
      // Map it to "Cancelled" rather than reporting it as an agent failure
      // — otherwise a clean cancel surfaces as a scary error to the user.
      if (abortSignal?.aborted || code === 143) {
        throw new CancelledError();
      }
      throw new Error(`Agent exited with non-zero code ${code}`);
    }
    emit({ kind: "phase", phase: "extracting" });
    const extracted = extractMdx(stdout);
    return { source: extracted, rawStdout: stdout, code };
  };

  const firstPrompt = buildPagePrompt({
    topic,
    type: type ?? undefined,
    generatedAtSha,
    generatedAt,
    agentId: agent.id,
    agentVersion: agent.version,
  });

  let attempt = 1;
  let source: string | null;
  let valid:
    | { ok: true; errors: string[]; frontmatterTitle?: string }
    | { ok: false; errors: string[] };

  try {
    const r = await runOnce(firstPrompt);
    source = r.source;
  } catch (err) {
    if (err instanceof CancelledError) {
      emit({ kind: "cancelled" });
      return { ok: false, phase: "cancelled", errors: [], attempts: attempt, message: "Cancelled" };
    }
    const message = err instanceof Error ? err.message : String(err);
    emit({ kind: "error", phase: "agent", message });
    return { ok: false, phase: "agent", errors: [message], attempts: attempt, message };
  }

  const tryValidate = async (
    src: string,
  ): Promise<{ ok: true; errors: string[]; frontmatterTitle?: string } | { ok: false; errors: string[] }> => {
    emit({ kind: "phase", phase: "validating" });
    const comp = validateComponents(src);
    if (!comp.ok) return { ok: false, errors: comp.errors };
    try {
      const { frontmatter } = await compilePage(src);
      return { ok: true, errors: [], frontmatterTitle: frontmatter.title };
    } catch (err) {
      return {
        ok: false,
        errors: [err instanceof Error ? err.message : String(err)],
      };
    }
  };

  if (!source) {
    valid = { ok: false, errors: ["Could not extract MDX from agent output."] };
  } else {
    valid = await tryValidate(source);
  }

  if (!valid.ok) {
    emit({ kind: "validation-error", attempt, errors: valid.errors });
    attempt = 2;
    const retryPrompt = `${firstPrompt}\n\n---\n\nYour previous attempt failed validation with these errors:\n\n${valid.errors
      .map((e) => `- ${e}`)
      .join("\n")}\n\nRegenerate the page, fixing the errors. Respond with the fenced MDX block only.`;
    try {
      const r = await runOnce(retryPrompt);
      source = r.source;
    } catch (err) {
      if (err instanceof CancelledError) {
        return { ok: false, phase: "cancelled", errors: [], attempts: attempt, message: "Cancelled" };
      }
      const message = err instanceof Error ? err.message : String(err);
      emit({ kind: "error", phase: "agent", message });
      return { ok: false, phase: "agent", errors: [message], attempts: attempt, message };
    }
    if (!source) {
      valid = { ok: false, errors: ["Retry: could not extract MDX from agent output."] };
    } else {
      valid = await tryValidate(source);
    }
  }

  if (!valid.ok || !source) {
    const errors = valid.ok ? [] : valid.errors;
    emit({
      kind: "error",
      phase: "validation",
      errors,
      preserved_source: source,
    });
    return { ok: false, phase: "validation", errors, attempts: attempt };
  }

  emit({ kind: "phase", phase: "writing" });

  // Drift capture (ADR-0002): stamp body/signature hashes for every
  // resolvable reference before the page hits disk. Best-effort — a failed
  // capture writes the page as-is and the view-time check degrades to its
  // git fallback.
  source = await captureReferenceHashes(source, cwd);

  const title = valid.frontmatterTitle ?? topic;

  let slug: string;
  if (opts.overwriteSlug) {
    slug = opts.overwriteSlug;
  } else {
    slug = await resolveSlug(title, cwd);
  }
  const result = await writePage(slug, source, { cwd, overwrite: !!opts.overwriteSlug });

  emit({
    kind: "done",
    slug: result.slug,
    path: result.path,
    attempts: attempt,
    url: `/wiki/${result.slug}`,
  });

  return {
    ok: true,
    slug: result.slug,
    path: result.path,
    url: `/wiki/${result.slug}`,
    attempts: attempt,
  };
}
