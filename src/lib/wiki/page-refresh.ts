/**
 * Incremental Page refresh and explicit Revalidation (ADR-0039).
 *
 * This is the one deep write seam shared by reader and agent-facing adapters:
 * prepare exact Page/source revisions, let a spawned Agent propose private
 * anchored edits, materialize and validate the complete Page, then re-check
 * both revisions under the global wiki write lock before publishing.
 *
 * That sequence — and the locking and revision binding that make it safe — is all
 * this file holds. Three concerns it used to carry inline now live next door
 * (AUD-013), each pure and testable on its own:
 *
 *   - {@link ./refresh-evidence} — the revisions a refresh is bound to, and the
 *     bounded source evidence the Agent is shown;
 *   - {@link ./refresh-prompt} — what the Agent is asked, single and grouped;
 *   - {@link ./refresh-proposal} — parsing what it answered, and applying it.
 */

import { meteredAgent, type Agent } from "@/lib/agents";
import { systemGit, type GitPort } from "@/lib/git";
import {
  captureReferenceHashesStrict,
  checkPageDrift,
} from "@/lib/drift";
import { splitPage, joinPage, type SplitPage } from "@/lib/drift/frontmatter";
import { readPage } from "./read";
import { writePage } from "./write";
import { withExpandLock } from "./expand-lock";
import { scannableBody } from "./validate";
import { validatePageCompleteness } from "./page-completeness";
import { checkPageRenderability } from "./renderability";
import {
  loadOrBuildRoutingMap,
  reportRoutingMapRebuildFailure,
  writeRoutingMap,
} from "./routing-map";
import {
  commitWikiBatch,
  type CommitWikiBatch,
  type WikiBatchMutation,
} from "./batch-commit";
import { validateCrossLinkTargets } from "./crosslinks";
import { pageUrl } from "./page-url";
import {
  emptyBucket,
  estimateTokens,
  recordCall,
  type TokenBucket,
} from "./token-usage";
import {
  evidenceFor,
  createRefreshEvidenceContext,
  revision,
  sourceSnapshot,
  type RefreshEvidenceContext,
  type PreparedRefresh,
} from "./refresh-evidence";
import {
  buildRefreshPrompt,
  buildRetryPrompt,
  groupedRefreshPrompt,
  refLabel,
  MAX_GROUPED_REFRESH_PAGES,
  type PreparedBatchPage,
} from "./refresh-prompt";
import {
  applyAnchoredEdits,
  extractGroupedRefreshProposals,
  parseProposal,
  type AnchoredEdit,
} from "./refresh-proposal";

// Re-exported: these are part of this seam's published surface, and callers
// (route handlers, the MCP adapter, tests) should not have to know which
// collaborator holds them.
export type { AnchoredEdit } from "./refresh-proposal";
export { extractGroupedRefreshProposals } from "./refresh-proposal";
export { MAX_GROUPED_REFRESH_PAGES } from "./refresh-prompt";

export type RefreshPageResult =
  | {
      status: "updated";
      slug: string;
      url: string;
      attempts: number;
      editsApplied: number;
      summary?: string;
    }
  | {
      status: "revalidation-required";
      slug: string;
      attempts: number;
      summary?: string;
    }
  | {
      status: "needs-full-repair";
      slug: string;
      attempts: number;
      errors: string[];
    }
  | { status: "conflict"; target: "page" | "source"; message: string }
  | { status: "not-found"; slug: string }
  | { status: "invalid"; errors: string[] }
  | { status: "busy" }
  | { status: "cancelled" };

export type RevalidatePageResult =
  | {
      status: "revalidated";
      slug: string;
      url: string;
      verifiedAtSha: string;
      sourceClean: boolean;
    }
  | { status: "forbidden" }
  | { status: "not-found"; slug: string }
  | { status: "invalid"; errors: string[] }
  | { status: "conflict"; target: "source"; message: string }
  | { status: "busy" };

export type RefreshPageOptions = {
  slug: string;
  agent: Agent;
  cwd: string;
  wikiDir: string;
  git?: GitPort;
  now?: () => Date;
  abortSignal?: AbortSignal;
  onAgentChunk?: (chunk: string) => void;
  /**
   * A proposal already paid for by a grouped invocation. The revisions bind it
   * to the exact Page and source snapshot the grouped Agent inspected.
   */
  seededProposal?: {
    raw: string;
    pageRevision: string;
    sourceRevision: string;
  };
};

export type RefreshRunMetrics = {
  agentCalls: number;
  inputTokens: number;
  outputTokens: number;
  elapsedMs: number;
  avoidedFullRegenerations: number;
  avoidedFullPageOutputTokens: number;
  outcomes: Record<string, number>;
  fallbackReasons: Record<string, number>;
};

export type RefreshPagesResult = {
  pages: Array<{ slug: string; result: RefreshPageResult }>;
  metrics: RefreshRunMetrics;
};

export type RefreshPageProgress =
  | { slug: string; status: "queued" | "running" }
  | { slug: string; status: "done"; result: RefreshPageResult };

export type RefreshPagesOptions = Omit<
  RefreshPageOptions,
  "slug" | "seededProposal"
> & {
  slugs: readonly string[];
  onProgress?: (progress: RefreshPageProgress) => void;
  /** Two-phase Wiki publication seam; injected by operation-count tests. */
  commitBatch?: CommitWikiBatch;
  /** Maximum number of Page snapshots prepared concurrently (clamped 1..32). */
  prepareConcurrency?: number;
};

const DEFAULT_PREPARE_CONCURRENCY = 8;
const MAX_PREPARE_CONCURRENCY = 32;

function prepareConcurrency(value: number | undefined, work: number): number {
  if (work === 0) return 0;
  const requested = Number.isFinite(value)
    ? Math.floor(value as number)
    : DEFAULT_PREPARE_CONCURRENCY;
  return Math.min(
    MAX_PREPARE_CONCURRENCY,
    work,
    Math.max(1, requested),
  );
}

/** Apply an async operation with bounded workers while retaining input order. */
export async function mapRefreshPreparationsOrdered<T, R>(
  items: readonly T[],
  concurrency: number,
  operation: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const requested = Number.isFinite(concurrency)
    ? Math.floor(concurrency)
    : 1;
  const limit = Math.min(32, items.length, Math.max(1, requested));
  const results = new Array<R>(items.length);
  const errors: Array<{ index: number; error: unknown }> = [];
  let next = 0;
  const workers = Array.from({ length: limit }, async () => {
    for (;;) {
      const index = next++;
      if (index >= items.length) return;
      try {
        results[index] = await operation(items[index], index);
      } catch (error) {
        errors.push({ index, error });
      }
    }
  });
  await Promise.all(workers);
  const first = errors.sort((left, right) => left.index - right.index)[0];
  if (first) throw first.error;
  return results;
}

export type RevalidatePageOptions = {
  slug: string;
  authority: "human" | "direct";
  cwd: string;
  wikiDir: string;
  git?: GitPort;
  now?: () => Date;
};

async function prepareRefresh(
  opts: Pick<RefreshPageOptions, "slug" | "cwd" | "wikiDir" | "git">,
  context?: RefreshEvidenceContext,
): Promise<PreparedRefresh | RefreshPageResult> {
  const raw = await readPage(opts.slug, opts.wikiDir);
  if (!raw) return { status: "not-found", slug: opts.slug };
  const page = splitPage(raw.source);
  if (!page) {
    return {
      status: "invalid",
      errors: [`Page "${opts.slug}" has invalid frontmatter.`],
    };
  }
  const source = await sourceSnapshot(page.frontmatter, opts.cwd, context);
  if ("errors" in source) {
    return {
      status: "needs-full-repair",
      slug: opts.slug,
      attempts: 0,
      errors: source.errors,
    };
  }
  const report = await checkPageDrift(page.frontmatter, opts.cwd, undefined, {
    coarse: false,
    git: opts.git,
    files: context?.files,
    resolver: context?.resolver,
  });
  const stale = report.refs.filter((ref) => ref.status !== "fresh");
  if (stale.some((ref) => ref.status === "broken" || ref.status === "unknown")) {
    return {
      status: "needs-full-repair",
      slug: opts.slug,
      attempts: 0,
      errors: stale.map(
        (ref) => `${refLabel(ref.ref)}${ref.reason}`,
      ),
    };
  }
  return {
    rawSource: raw.source,
    page,
    pageRevision: revision(raw.source),
    source,
    stale,
    evidence: await evidenceFor(stale, source, context?.resolver),
  };
}

function componentContract(body: string, name: "Citation" | "CrossLink"): string[] {
  const pattern = new RegExp(`<${name}\\b[\\s\\S]*?\\/>`, "g");
  return [...scannableBody(body).matchAll(pattern)].map(
    (match) => match[0],
  );
}

async function validateCandidate(
  original: SplitPage,
  body: string,
  wikiDir: string,
): Promise<{ source: string } | { errors: string[] }> {
  const errors: string[] = [];
  if (
    JSON.stringify(componentContract(original.body, "Citation")) !==
    JSON.stringify(componentContract(body, "Citation"))
  ) {
    errors.push(
      "Localized refresh changed the Page Citation contract; use explicit full repair.",
    );
  }
  if (
    JSON.stringify(componentContract(original.body, "CrossLink")) !==
    JSON.stringify(componentContract(body, "CrossLink"))
  ) {
    errors.push(
      "Localized refresh changed the Page CrossLink contract; use explicit full repair.",
    );
  }
  const source = joinPage(original.data, body);
  const renderability = await checkPageRenderability(source);
  if (!renderability.ok) errors.push(...renderability.errors);
  const completeness = validatePageCompleteness(source);
  if (!completeness.ok) errors.push(...completeness.errors);
  // Load-or-build (COD-47): a missing or version-stale `index.json` is a cold
  // cache, not an empty wiki. Reading it as nullable here would fail every
  // authored CrossLink on a Page this seam never touched.
  const map = await loadOrBuildRoutingMap(wikiDir);
  errors.push(
    ...validateCrossLinkTargets(source, map, [original.frontmatter.title]),
  );
  return errors.length > 0 ? { errors } : { source };
}

async function invokeProposal(
  opts: RefreshPageOptions,
  prompt: string,
): Promise<string | RefreshPageResult> {
  const result = await opts.agent.invoke(prompt, {
    cwd: opts.cwd,
    signal: opts.abortSignal,
    onChunk: opts.onAgentChunk,
  });
  if (opts.abortSignal?.aborted || result.code === 143) {
    return { status: "cancelled" };
  }
  if (result.code !== 0) {
    return {
      status: "needs-full-repair",
      slug: opts.slug,
      attempts: 1,
      errors: [
        result.stderr ||
          `Refresh Agent exited with non-zero code ${String(result.code)}.`,
      ],
    };
  }
  return result.stdout;
}

type DeferredRefreshPublication = {
  kind: "deferred";
  publish: WikiBatchMutation<RefreshPageResult>;
};

async function runRefreshPage(
  opts: RefreshPageOptions,
  deferPublish: boolean,
  preparedOverride?: PreparedRefresh,
): Promise<RefreshPageResult | DeferredRefreshPublication> {
  const prepared = preparedOverride ?? (await prepareRefresh(opts));
  if (!("rawSource" in prepared)) return prepared;

  if (
    opts.seededProposal &&
    opts.seededProposal.pageRevision !== prepared.pageRevision
  ) {
    return {
      status: "conflict",
      target: "page",
      message:
        "The Page changed after the grouped refresh Agent inspected it. Nothing was written.",
    };
  }
  if (
    opts.seededProposal &&
    opts.seededProposal.sourceRevision !== prepared.source.revision
  ) {
    return {
      status: "conflict",
      target: "source",
      message:
        "Referenced source changed after the grouped refresh Agent inspected it. Nothing was written.",
    };
  }

  let rawResponse: string;
  if (opts.seededProposal) {
    rawResponse = opts.seededProposal.raw;
  } else {
    const invoked = await invokeProposal(opts, buildRefreshPrompt(prepared));
    if (typeof invoked !== "string") return invoked;
    rawResponse = invoked;
  }
  let attempts = 1;
  let proposal = parseProposal(rawResponse);
  let candidate:
    | { source: string; body: string; edits: AnchoredEdit[]; summary?: string }
    | null = null;
  let errors: string[] = [];

  for (;;) {
    if ("errors" in proposal) {
      errors = proposal.errors;
    } else if (proposal.disposition === "unchanged") {
      return {
        status: "revalidation-required",
        slug: opts.slug,
        attempts,
        ...(proposal.summary ? { summary: proposal.summary } : {}),
      };
    } else {
      const applied = applyAnchoredEdits(prepared.page.body, proposal.edits);
      if ("errors" in applied) {
        errors = applied.errors;
      } else {
        const validated = await validateCandidate(
          prepared.page,
          applied.body,
          opts.wikiDir,
        );
        if ("errors" in validated) {
          errors = validated.errors;
        } else {
          candidate = {
            source: validated.source,
            body: applied.body,
            edits: proposal.edits,
            ...(proposal.summary ? { summary: proposal.summary } : {}),
          };
          break;
        }
      }
    }

    if (attempts >= 2) {
      return {
        status: "needs-full-repair",
        slug: opts.slug,
        attempts,
        errors,
      };
    }
    attempts += 1;
    const retry = await invokeProposal(
      opts,
      buildRetryPrompt(prepared, errors, rawResponse),
    );
    if (typeof retry !== "string") return retry;
    rawResponse = retry;
    proposal = parseProposal(rawResponse);
  }

  const publish = async (
    rebuildRoutingMap: boolean,
  ): Promise<RefreshPageResult> => {
      const current = await readPage(opts.slug, opts.wikiDir);
      if (!current || revision(current.source) !== prepared.pageRevision) {
        return {
          status: "conflict",
          target: "page",
          message:
            "The Page changed after the refresh Agent inspected it. Nothing was written.",
        };
      }
      const currentPage = splitPage(current.source);
      if (!currentPage) {
        return {
          status: "invalid",
          errors: ["The current Page no longer has valid frontmatter."],
        };
      }
      const currentSource = await sourceSnapshot(
        currentPage.frontmatter,
        opts.cwd,
      );
      if (
        "errors" in currentSource ||
        currentSource.revision !== prepared.source.revision
      ) {
        return {
          status: "conflict",
          target: "source",
          message:
            "Referenced source changed after the refresh Agent inspected it. Nothing was written.",
        };
      }
      const sha = await (opts.git ?? systemGit).headSha(opts.cwd);
      if (!sha) {
        return {
          status: "invalid",
          errors: ["Cannot refresh without a usable git HEAD."],
        };
      }
      const finalPage = splitPage(candidate!.source)!;
      finalPage.data.generated_at_sha = sha;
      finalPage.data.generated_at = (opts.now?.() ?? new Date()).toISOString();
      finalPage.data.generated_by = {
        agent_id: opts.agent.id,
        version: opts.agent.version,
      };
      delete finalPage.data.verified_at_sha;
      delete finalPage.data.verified_at;
      delete finalPage.data.verified_by;
      delete finalPage.data.verified_source_clean;

      const captured = await captureReferenceHashesStrict(
        joinPage(finalPage.data, finalPage.body),
        opts.cwd,
      );
      if (!captured.ok) {
        return {
          status: "needs-full-repair",
          slug: opts.slug,
          attempts,
          errors: captured.errors,
        };
      }
      const finalValidation = await validateCandidate(
        currentPage,
        splitPage(captured.source)!.body,
        opts.wikiDir,
      );
      if ("errors" in finalValidation) {
        return {
          status: "needs-full-repair",
          slug: opts.slug,
          attempts,
          errors: finalValidation.errors,
        };
      }
      // validateCandidate intentionally rebuilds from the original raw
      // frontmatter, so publish the strictly captured/stamped source instead.
      const finalRenderability = await checkPageRenderability(captured.source);
      if (!finalRenderability.ok) {
        return {
          status: "needs-full-repair",
          slug: opts.slug,
          attempts,
          errors: finalRenderability.errors,
        };
      }
      await writePage(opts.slug, captured.source, {
        wikiDir: opts.wikiDir,
        overwrite: true,
      });
      if (rebuildRoutingMap) {
        await writeRoutingMap(opts.wikiDir).catch((error) => {
          reportRoutingMapRebuildFailure("page refresh update", error);
        });
      }
      return {
        status: "updated",
        slug: opts.slug,
        url: pageUrl({
          id: currentPage.frontmatter.id,
          title: currentPage.frontmatter.title,
          slug: opts.slug,
        }),
        attempts,
        editsApplied: candidate!.edits.length,
        ...(candidate!.summary ? { summary: candidate!.summary } : {}),
      };
  };

  if (deferPublish) {
    return {
      kind: "deferred",
      publish: async () => {
        const value = await publish(false);
        return { changed: value.status === "updated", value };
      },
    };
  }

  const locked = await withExpandLock<RefreshPageResult>(opts.wikiDir, () =>
    publish(true),
  );
  return locked.ok ? locked.value : { status: "busy" };
}

export async function refreshPage(
  opts: RefreshPageOptions,
): Promise<RefreshPageResult> {
  return (await runRefreshPage(opts, false)) as RefreshPageResult;
}

function count(
  target: Record<string, number>,
  key: string,
  amount = 1,
): void {
  target[key] = (target[key] ?? 0) + amount;
}

function metricsFor(
  bucket: TokenBucket,
  startedAt: number,
  pages: readonly { slug: string; result: RefreshPageResult }[],
  preparedBySlug: ReadonlyMap<string, PreparedRefresh>,
): RefreshRunMetrics {
  const outcomes: Record<string, number> = {};
  const fallbackReasons: Record<string, number> = {};
  let avoidedFullRegenerations = 0;
  let avoidedFullPageOutputTokens = 0;
  for (const page of pages) {
    count(outcomes, page.result.status);
    if (
      page.result.status === "updated" ||
      page.result.status === "revalidation-required"
    ) {
      avoidedFullRegenerations += 1;
      const prepared = preparedBySlug.get(page.slug);
      if (prepared) {
        avoidedFullPageOutputTokens += estimateTokens(prepared.rawSource);
      }
    }
    if (page.result.status === "needs-full-repair") {
      for (const reason of page.result.errors) count(fallbackReasons, reason);
    }
  }
  return {
    agentCalls: bucket.calls,
    inputTokens: bucket.promptTokens,
    outputTokens: bucket.outputTokens,
    elapsedMs: Math.max(0, Date.now() - startedAt),
    avoidedFullRegenerations,
    avoidedFullPageOutputTokens,
    outcomes,
    fallbackReasons,
  };
}

/**
 * Refresh a dashboard batch with bounded shared Agent calls. Every Page keeps
 * independent revision binding, validation, strict hash capture, and conflict
 * reporting; successful candidates publish together under one strict lock and
 * one routing-map rebuild. A malformed/missing grouped member receives its own
 * one-shot localized repair retry without affecting siblings.
 */
export async function refreshPages(
  opts: RefreshPagesOptions,
): Promise<RefreshPagesResult> {
  const startedAt = Date.now();
  const bucket = emptyBucket();
  const agent = meteredAgent(opts.agent, (call) => recordCall(bucket, call));
  const slugs = [...new Set(opts.slugs)];
  const results = new Map<string, RefreshPageResult>();
  const preparedBySlug = new Map<string, PreparedRefresh>();
  const preparationContext = createRefreshEvidenceContext();
  const deferred: Array<{
    slug: string;
    publication: DeferredRefreshPublication;
  }> = [];
  const recordResult = (slug: string, result: RefreshPageResult): void => {
    results.set(slug, result);
    opts.onProgress?.({ slug, status: "done", result });
  };
  const recordExecution = (
    slug: string,
    result: RefreshPageResult | DeferredRefreshPublication,
  ): void => {
    if ("kind" in result && result.kind === "deferred") {
      deferred.push({ slug, publication: result });
    } else {
      recordResult(slug, result as RefreshPageResult);
    }
  };

  for (const slug of slugs) opts.onProgress?.({ slug, status: "queued" });

  // Preparation overlaps Page reads, source snapshots, drift probes, and
  // evidence assembly while the shared context deduplicates each source read
  // and symbol index. The helper keeps the concurrency bounded, preserves
  // input order, and settles every preparation before surfacing the earliest
  // infrastructure error.
  const preparationResults = await mapRefreshPreparationsOrdered(
    slugs,
    prepareConcurrency(opts.prepareConcurrency, slugs.length),
    (slug) =>
      prepareRefresh(
        {
          slug,
          cwd: opts.cwd,
          wikiDir: opts.wikiDir,
          git: opts.git,
        },
        preparationContext,
      ),
  );

  // Flush preparation results in input order so a fast worker cannot reorder
  // the externally visible completion stream.
  for (let index = 0; index < slugs.length; index += 1) {
    const slug = slugs[index];
    const prepared = preparationResults[index];
    if ("rawSource" in prepared) {
      preparedBySlug.set(slug, prepared);
    } else {
      recordResult(slug, prepared);
    }
  }

  const preparedPages = slugs
    .map((slug) => {
      const prepared = preparedBySlug.get(slug);
      return prepared ? { slug, prepared } : null;
    })
    .filter((page): page is PreparedBatchPage => page !== null);

  for (
    let index = 0;
    index < preparedPages.length;
    index += MAX_GROUPED_REFRESH_PAGES
  ) {
    const group = preparedPages.slice(
      index,
      index + MAX_GROUPED_REFRESH_PAGES,
    );
    if (opts.abortSignal?.aborted) {
      for (const { slug } of group) recordResult(slug, { status: "cancelled" });
      continue;
    }

    for (const { slug } of group) opts.onProgress?.({ slug, status: "running" });

    if (group.length === 1) {
      const { slug, prepared } = group[0];
      recordExecution(
        slug,
        await runRefreshPage(
          {
            slug,
            agent,
            cwd: opts.cwd,
            wikiDir: opts.wikiDir,
            git: opts.git,
            now: opts.now,
            abortSignal: opts.abortSignal,
            onAgentChunk: opts.onAgentChunk,
          },
          true,
          prepared,
        ),
      );
      continue;
    }

    const response = await agent.invoke(groupedRefreshPrompt(group), {
      cwd: opts.cwd,
      signal: opts.abortSignal,
      onChunk: opts.onAgentChunk,
    });
    if (opts.abortSignal?.aborted || response.code === 143) {
      for (const { slug } of group) recordResult(slug, { status: "cancelled" });
      continue;
    }
    if (response.code !== 0) {
      const reason =
        response.stderr ||
        `Grouped refresh Agent exited with non-zero code ${String(response.code)}.`;
      for (const { slug } of group) {
        recordResult(slug, {
          status: "needs-full-repair",
          slug,
          attempts: 1,
          errors: [reason],
        });
      }
      continue;
    }

    const proposals = extractGroupedRefreshProposals(
      response.stdout,
      group.map(({ slug }) => slug),
    );
    for (const { slug, prepared } of group) {
      const raw =
        proposals.get(slug) ??
        "Grouped response omitted this Page's independently extractable proposal.";
      recordExecution(
        slug,
        await runRefreshPage(
          {
            slug,
            agent,
            cwd: opts.cwd,
            wikiDir: opts.wikiDir,
            git: opts.git,
            now: opts.now,
            abortSignal: opts.abortSignal,
            onAgentChunk: opts.onAgentChunk,
            seededProposal: {
              raw,
              pageRevision: prepared.pageRevision,
              sourceRevision: prepared.source.revision,
            },
          },
          true,
          prepared,
        ),
      );
    }
  }

  if (deferred.length > 0) {
    const committed = await (opts.commitBatch ?? commitWikiBatch)(
      opts.wikiDir,
      deferred.map(({ publication }) => publication.publish),
    );
    if (!committed.ok) {
      for (const { slug } of deferred) recordResult(slug, { status: "busy" });
    } else {
      for (let index = 0; index < deferred.length; index++) {
        const { slug } = deferred[index];
        const result = committed.results[index];
        if (result.ok) {
          recordResult(slug, result.value);
        } else {
          recordResult(slug, {
            status: "needs-full-repair",
            slug,
            attempts: 0,
            errors: [
              result.error instanceof Error
                ? result.error.message
                : String(result.error),
            ],
          });
        }
      }
    }
  }

  const pages = slugs.map((slug) => ({
    slug,
    result:
      results.get(slug) ??
      ({
        status: "needs-full-repair",
        slug,
        attempts: 0,
        errors: ["Refresh batch produced no result for this Page."],
      } satisfies RefreshPageResult),
  }));
  return {
    pages,
    metrics: metricsFor(bucket, startedAt, pages, preparedBySlug),
  };
}

export async function revalidatePage(
  opts: RevalidatePageOptions,
): Promise<RevalidatePageResult> {
  if (opts.authority !== "human" && opts.authority !== "direct") {
    return { status: "forbidden" };
  }
  const locked = await withExpandLock<RevalidatePageResult>(
    opts.wikiDir,
    async () => {
      const current = await readPage(opts.slug, opts.wikiDir);
      if (!current) return { status: "not-found", slug: opts.slug };
      const page = splitPage(current.source);
      if (!page) {
        return {
          status: "invalid",
          errors: [`Page "${opts.slug}" has invalid frontmatter.`],
        };
      }
      const before = await sourceSnapshot(page.frontmatter, opts.cwd);
      if ("errors" in before) return { status: "invalid", errors: before.errors };
      const sha = await (opts.git ?? systemGit).headSha(opts.cwd);
      if (!sha) {
        return {
          status: "invalid",
          errors: ["Cannot Revalidate without a usable git HEAD."],
        };
      }
      const dirty = await (opts.git ?? systemGit).dirtyFiles(opts.cwd);
      page.data.verified_at_sha = sha;
      page.data.verified_at = (opts.now?.() ?? new Date()).toISOString();
      page.data.verified_by = opts.authority;
      page.data.verified_source_clean = dirty !== null && dirty.length === 0;

      const captured = await captureReferenceHashesStrict(
        joinPage(page.data, page.body),
        opts.cwd,
      );
      if (!captured.ok) {
        return { status: "invalid", errors: captured.errors };
      }
      const validation = await validateCandidate(
        page,
        page.body,
        opts.wikiDir,
      );
      if ("errors" in validation) {
        return { status: "invalid", errors: validation.errors };
      }
      const after = await sourceSnapshot(page.frontmatter, opts.cwd);
      if ("errors" in after || after.revision !== before.revision) {
        return {
          status: "conflict",
          target: "source",
          message:
            "Referenced source changed during Revalidation. Nothing was written.",
        };
      }
      const finalRenderability = await checkPageRenderability(captured.source);
      if (!finalRenderability.ok) {
        return {
          status: "invalid",
          errors: finalRenderability.errors,
        };
      }
      await writePage(opts.slug, captured.source, {
        wikiDir: opts.wikiDir,
        overwrite: true,
      });
      await writeRoutingMap(opts.wikiDir).catch((error) => {
        reportRoutingMapRebuildFailure("page refresh revalidation", error);
      });
      return {
        status: "revalidated",
        slug: opts.slug,
        url: pageUrl({
          id: page.frontmatter.id,
          title: page.frontmatter.title,
          slug: opts.slug,
        }),
        verifiedAtSha: sha,
        sourceClean: dirty !== null && dirty.length === 0,
      };
    },
  );
  return locked.ok ? locked.value : { status: "busy" };
}
