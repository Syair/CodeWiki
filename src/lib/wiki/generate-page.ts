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

import { collectAgentOutput, invokeAgent, type AgentStatus } from "@/lib/agents";
import { buildPagePrompt } from "@/lib/wiki/prompts";
import { extractMdx } from "@/lib/wiki/extract";
import { validateComponents } from "@/lib/wiki/validate";
import { compilePage } from "@/lib/wiki/render";
import { PageExistsError, resolveSlug, writePage } from "@/lib/wiki/write";
import { captureReferenceHashes } from "@/lib/drift";
import { isValidSlug, readPage } from "@/lib/wiki/read";
import { splitPage } from "@/lib/drift/frontmatter";
import { newPageId } from "@/lib/wiki/id";
import { stampIdentity, writeRoutingMap, loadRoutingMap } from "@/lib/wiki/routing-map";
import { bindCrossLinkIds } from "@/lib/wiki/crosslinks";
import type { PageType, Provenance } from "@/lib/wiki/schema";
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
  /** Source root: where the agent runs and references are resolved/hashed. */
  cwd: string;
  /** Wiki output dir (ADR-0023): where the page + routing map are written. */
  wikiDir: string;
  /** If set, regen-in-place: skip resolveSlug, overwrite the existing page. */
  overwriteSlug?: string;
  /** How this page was created (ADR-0014). Defaults to "outline". */
  provenance?: Provenance;
  /** Forest parent's page id (ADR-0013). Omit/null ⇒ this page is a root. */
  parent?: string | null;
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
    const { stdout } = await exec("git rev-parse --short HEAD", {
      cwd,
      timeout: 10_000,
    });
    return stdout.trim();
  } catch {
    return "unknown";
  }
}

export async function generatePage(opts: GenerateOptions): Promise<GenerateResult> {
  const { agent, topic, cwd, wikiDir, abortSignal, onEvent } = opts;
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
    const { stdout, stderr, code } = await collectAgentOutput(child, {
      signal: abortSignal,
      onChunk: (chunk) => {
        emit({ kind: "agent-stdout", data: chunk });
      },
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

  // Stamp immutable identity (ADR-0013). On regen, reuse the existing page's
  // id so identity — and every inbound cross-link — survives the rewrite, and
  // likewise preserve its forest `parent` and `provenance`. The agent's MDX
  // never carries these three, so a regen that didn't read them back would
  // orphan the page (drop its parent → it re-roots in the sidebar) and reset
  // provenance to "outline". An explicit opt still wins (e.g. a deliberate
  // re-parent); only an *omitted* field falls back to the existing value.
  let pageId: string | undefined;
  let existingParent: string | null = null;
  let existingProvenance: Provenance | null = null;
  if (opts.overwriteSlug) {
    const existing = await readPage(opts.overwriteSlug, wikiDir);
    const fm = existing ? splitPage(existing.source)?.frontmatter : undefined;
    pageId = fm?.id;
    existingParent = fm?.parent ?? null;
    existingProvenance = fm?.provenance ?? null;
  }
  pageId ??= newPageId();
  source = stampIdentity(source, {
    id: pageId,
    provenance: opts.provenance ?? existingProvenance ?? "outline",
    parent: opts.parent !== undefined ? opts.parent : existingParent,
  });

  // Bind this page's cross-links to their targets' ids (ADR-0013) so they
  // survive a later rename or merge. Targets not yet in the map stay
  // title-only and get bound on a future regen.
  const existingMap = await loadRoutingMap(wikiDir);
  if (existingMap) source = bindCrossLinkIds(source, existingMap);

  const title = valid.frontmatterTitle ?? topic;

  let result: { slug: string; path: string };
  if (opts.overwriteSlug) {
    result = await writePage(opts.overwriteSlug, source, { wikiDir, overwrite: true });
  } else {
    // resolveSlug → writePage is check-then-act: a concurrent generation
    // (batch runner runs 3 at once) can claim the slug between the two.
    // writePage's claim is atomic, so on collision just re-resolve and retry.
    result = await (async () => {
      for (let i = 0; ; i++) {
        const slug = await resolveSlug(title, wikiDir);
        try {
          return await writePage(slug, source, { wikiDir, overwrite: false });
        } catch (err) {
          if (!(err instanceof PageExistsError) || i >= 4) throw err;
        }
      }
    })();
  }

  // Refresh the derived routing map (ADR-0013). Best-effort: the page is
  // already on disk, so a failed rebuild self-heals on the next structural
  // change rather than failing an otherwise-successful generation.
  await writeRoutingMap(wikiDir).catch(() => {});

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
