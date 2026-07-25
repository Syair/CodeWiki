/**
 * Incremental Page refresh and explicit Revalidation (ADR-0039).
 *
 * This is the one deep write seam shared by reader and agent-facing adapters:
 * prepare exact Page/source revisions, let a spawned Agent propose private
 * anchored edits, materialize and validate the complete Page, then re-check
 * both revisions under the global wiki write lock before publishing.
 */

import { createHash } from "node:crypto";
import { meteredAgent, type Agent } from "@/lib/agents";
import { systemGit, type GitPort } from "@/lib/git";
import {
  captureReferenceHashesStrict,
  checkPageDrift,
  defaultSymbolResolver,
  langForPath,
  type RefDrift,
} from "@/lib/drift";
import { splitPage, joinPage, type SplitPage } from "@/lib/drift/frontmatter";
import { readProjectFile, sliceLines } from "@/lib/drift/read-source";
import type { Frontmatter, Reference } from "./schema";
import { readPage } from "./read";
import { writePage } from "./write";
import { withExpandLock } from "./expand-lock";
import { validateComponents, scannableBody } from "./validate";
import { validatePageCompleteness } from "./page-completeness";
import { validatePageCompiles } from "./compile-validation";
import {
  loadOrBuildRoutingMap,
  writeRoutingMap,
} from "./routing-map";
import { validateCrossLinkTargets } from "./crosslinks";
import { pageUrl } from "./page-url";
import {
  emptyBucket,
  estimateTokens,
  recordCall,
  type TokenBucket,
} from "./token-usage";

export type AnchoredEdit = {
  find: string;
  replaceWith: string;
};

type RefreshProposal =
  | { disposition: "patch"; edits: AnchoredEdit[]; summary?: string }
  | { disposition: "unchanged"; summary?: string };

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

export type RefreshPagesOptions = Omit<
  RefreshPageOptions,
  "slug" | "seededProposal"
> & {
  slugs: readonly string[];
};

export type RevalidatePageOptions = {
  slug: string;
  authority: "human" | "direct";
  cwd: string;
  wikiDir: string;
  git?: GitPort;
  now?: () => Date;
};

type SourceSnapshot = {
  revision: string;
  files: Map<string, string>;
};

type PreparedRefresh = {
  rawSource: string;
  page: SplitPage;
  pageRevision: string;
  source: SourceSnapshot;
  stale: RefDrift[];
  evidence: string;
};

const MAX_EVIDENCE_CHARS = 24_000;
const MAX_ONE_EVIDENCE_CHARS = 8_000;
const MAX_EDITS = 16;
const MAX_EDIT_TEXT_CHARS = 32_000;
export const MAX_GROUPED_REFRESH_PAGES = 3;

function revision(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function referencedPaths(frontmatter: Frontmatter): string[] {
  return [
    ...new Set([
      ...frontmatter.references.map((ref) => ref.path),
      ...frontmatter.capabilities.map((cap) => cap.path),
    ]),
  ].sort();
}

async function sourceSnapshot(
  frontmatter: Frontmatter,
  cwd: string,
): Promise<SourceSnapshot | { errors: string[] }> {
  const files = new Map<string, string>();
  const errors: string[] = [];
  for (const path of referencedPaths(frontmatter)) {
    const file = await readProjectFile(cwd, path);
    if (file.kind !== "ok") {
      errors.push(
        `${path}: ${file.kind === "missing" ? "file does not exist" : "path escapes the source root"}.`,
      );
      continue;
    }
    files.set(path, file.text);
  }
  if (errors.length > 0) return { errors };
  const serialized = [...files]
    .map(([path, text]) => `${path}\0${text.length}\0${text}`)
    .join("\0");
  return { revision: revision(serialized), files };
}

function truncate(value: string, max: number): string {
  return value.length <= max
    ? value
    : `${value.slice(0, max)}\n…[evidence truncated]`;
}

async function evidenceFor(
  stale: RefDrift[],
  snapshot: SourceSnapshot,
): Promise<string> {
  const blocks: string[] = [];
  let remaining = MAX_EVIDENCE_CHARS;
  for (const item of stale) {
    if (remaining <= 0) break;
    const ref = item.ref;
    const text = snapshot.files.get(ref.path);
    if (text === undefined) continue;
    let current = text;
    if (ref.kind === "lines") {
      current = sliceLines(text, ref.lines) ?? text;
    } else if (ref.kind === "symbol") {
      const lang = langForPath(ref.path);
      const resolved = lang
        ? await defaultSymbolResolver(text, lang, ref.symbol).catch(() => null)
        : null;
      current = resolved?.text ?? text;
    }
    const label =
      ref.kind === "symbol"
        ? `${ref.path}#${ref.symbol}`
        : ref.kind === "lines"
          ? `${ref.path}#L${ref.lines[0]}-${ref.lines[1]}`
          : ref.path;
    const block = [
      `### ${label}`,
      `Drift verdict: ${item.status} — ${item.reason}`,
      "```",
      truncate(current, Math.min(MAX_ONE_EVIDENCE_CHARS, remaining)),
      "```",
    ].join("\n");
    blocks.push(block);
    remaining -= block.length;
  }
  return blocks.join("\n\n");
}

async function prepareRefresh(
  opts: Pick<RefreshPageOptions, "slug" | "cwd" | "wikiDir" | "git">,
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
  const source = await sourceSnapshot(page.frontmatter, opts.cwd);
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
    evidence: await evidenceFor(stale, source),
  };
}

function refLabel(ref: Reference): string {
  if (ref.kind === "symbol") return `${ref.path}#${ref.symbol}: `;
  if (ref.kind === "lines") {
    return `${ref.path}#L${ref.lines[0]}-${ref.lines[1]}: `;
  }
  return `${ref.path}: `;
}

function buildRefreshPrompt(prepared: PreparedRefresh): string {
  return `You are refreshing one Stale CodeWiki Page with the smallest safe edit.

## Authority and output

- You may propose localized edits or say the Page is unchanged.
- If the prose is still accurate, return disposition "unchanged". This is only a proposal; CodeWiki will require an authorized human or direct change-author Agent to Revalidate it.
- Otherwise return exact anchored edits against the current Page body.
- Do not change YAML frontmatter, Page identity, title, type, role, hierarchy, capabilities, Citations, References, or CrossLinks.
- Preserve all unaffected prose, manual nuance, headings, examples, and components.
- Each "find" string must occur exactly once in the Page body. Use enough surrounding text to make it unique.
- Return at most ${MAX_EDITS} edits.

Return JSON only, with one of these shapes:

{"disposition":"patch","edits":[{"find":"exact current text","replaceWith":"replacement text"}],"summary":"short reason"}
{"disposition":"unchanged","summary":"why the current prose remains accurate"}

## Current Page (exact revision ${prepared.pageRevision})

\`\`\`\`mdx
${prepared.rawSource}
\`\`\`\`

## Current source evidence (revision ${prepared.source.revision})

${prepared.evidence || "No changed Reference evidence was available. Return unchanged only if the Page is genuinely still accurate."}

Return JSON only.`;
}

function buildRetryPrompt(
  prepared: PreparedRefresh,
  errors: string[],
  rejected: string,
): string {
  return `${buildRefreshPrompt(prepared)}

## Localized repair retry

Your previous proposal was rejected:
${errors.map((error) => `- ${error}`).join("\n")}

Rejected response:
\`\`\`json
${rejected}
\`\`\`

Repair only the proposal. Do not broaden the Page rewrite. Return JSON only.`;
}

function parseProposal(raw: string): RefreshProposal | { errors: string[] } {
  const trimmed = raw.trim();
  const unfenced = trimmed
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/, "")
    .trim();
  const start = unfenced.indexOf("{");
  const end = unfenced.lastIndexOf("}");
  if (start < 0 || end < start) {
    return { errors: ["Agent response did not contain a JSON object."] };
  }
  let value: unknown;
  try {
    value = JSON.parse(unfenced.slice(start, end + 1));
  } catch (err) {
    return {
      errors: [
        `Agent response was not valid JSON: ${err instanceof Error ? err.message : String(err)}`,
      ],
    };
  }
  if (!value || typeof value !== "object") {
    return { errors: ["Refresh proposal must be a JSON object."] };
  }
  const record = value as Record<string, unknown>;
  const summary =
    typeof record.summary === "string" ? record.summary.trim() : undefined;
  if (record.disposition === "unchanged") {
    return { disposition: "unchanged", ...(summary ? { summary } : {}) };
  }
  if (record.disposition !== "patch" || !Array.isArray(record.edits)) {
    return {
      errors: ['Refresh proposal disposition must be "patch" or "unchanged".'],
    };
  }
  if (record.edits.length === 0 || record.edits.length > MAX_EDITS) {
    return {
      errors: [`Patch must contain between 1 and ${MAX_EDITS} edits.`],
    };
  }
  const edits: AnchoredEdit[] = [];
  let chars = 0;
  for (const [index, rawEdit] of record.edits.entries()) {
    if (!rawEdit || typeof rawEdit !== "object") {
      return { errors: [`Edit ${index + 1} must be an object.`] };
    }
    const edit = rawEdit as Record<string, unknown>;
    if (
      typeof edit.find !== "string" ||
      edit.find.length === 0 ||
      typeof edit.replaceWith !== "string"
    ) {
      return {
        errors: [
          `Edit ${index + 1} requires a non-empty string "find" and string "replaceWith".`,
        ],
      };
    }
    chars += edit.find.length + edit.replaceWith.length;
    edits.push({ find: edit.find, replaceWith: edit.replaceWith });
  }
  if (chars > MAX_EDIT_TEXT_CHARS) {
    return {
      errors: [
        `Patch carries ${chars} characters; localized edits are limited to ${MAX_EDIT_TEXT_CHARS}.`,
      ],
    };
  }
  return {
    disposition: "patch",
    edits,
    ...(summary ? { summary } : {}),
  };
}

function componentContract(body: string, name: "Citation" | "CrossLink"): string[] {
  const pattern = new RegExp(`<${name}\\b[\\s\\S]*?\\/>`, "g");
  return [...scannableBody(body).matchAll(pattern)].map(
    (match) => match[0],
  );
}

function applyAnchoredEdits(
  body: string,
  edits: AnchoredEdit[],
): { body: string } | { errors: string[] } {
  // `index` is carried through the sort below so the overlap message can name
  // the edits the agent actually sent. Sorting reorders these, so a position in
  // the sorted array is meaningless to the caller.
  const ranges: Array<AnchoredEdit & { start: number; end: number; index: number }> = [];
  const errors: string[] = [];
  for (const [index, edit] of edits.entries()) {
    const start = body.indexOf(edit.find);
    if (start < 0) {
      errors.push(
        `Edit ${index + 1} "find" did not match the current Page body.`,
      );
      continue;
    }
    if (body.indexOf(edit.find, start + edit.find.length) >= 0) {
      errors.push(
        `Edit ${index + 1} "find" is ambiguous because it occurs more than once.`,
      );
      continue;
    }
    ranges.push({ ...edit, start, end: start + edit.find.length, index });
  }
  if (errors.length > 0) return { errors };
  ranges.sort((a, b) => a.start - b.start);
  for (let i = 1; i < ranges.length; i++) {
    if (ranges[i].start < ranges[i - 1].end) {
      const [a, b] = [ranges[i - 1].index + 1, ranges[i].index + 1].sort((x, y) => x - y);
      return { errors: [`Edits ${a} and ${b} overlap.`] };
    }
  }
  let cursor = 0;
  let out = "";
  for (const range of ranges) {
    out += body.slice(cursor, range.start);
    out += range.replaceWith;
    cursor = range.end;
  }
  out += body.slice(cursor);
  return { body: out };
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
  const components = validateComponents(source);
  if (!components.ok) errors.push(...components.errors);
  const completeness = validatePageCompleteness(source);
  if (!completeness.ok) errors.push(...completeness.errors);
  // Load-or-build (COD-47): a missing or version-stale `index.json` is a cold
  // cache, not an empty wiki. Reading it as nullable here would fail every
  // authored CrossLink on a Page this seam never touched.
  const map = await loadOrBuildRoutingMap(wikiDir);
  errors.push(
    ...validateCrossLinkTargets(source, map, [original.frontmatter.title]),
  );
  try {
    await validatePageCompiles(source);
  } catch (err) {
    errors.push(
      `Page does not compile: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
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

export async function refreshPage(
  opts: RefreshPageOptions,
): Promise<RefreshPageResult> {
  const prepared = await prepareRefresh(opts);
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

  const locked = await withExpandLock<RefreshPageResult>(
    opts.wikiDir,
    async () => {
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
      await validatePageCompiles(captured.source);
      await writePage(opts.slug, captured.source, {
        wikiDir: opts.wikiDir,
        overwrite: true,
      });
      await writeRoutingMap(opts.wikiDir).catch(() => {});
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
    },
  );
  return locked.ok ? locked.value : { status: "busy" };
}

type PreparedBatchPage = {
  slug: string;
  prepared: PreparedRefresh;
};

function groupedRefreshPrompt(pages: readonly PreparedBatchPage[]): string {
  const manifest = JSON.stringify({
    pages: pages.map(({ slug }) => ({ slug })),
  });
  return `Assess ${pages.length} Stale CodeWiki Pages in one bounded response.

The response contract is strict:
1. Start with this exact manifest in a fenced JSON block: \`${manifest}\`.
2. Then emit one independently extractable section per manifest entry:
   <CODEWIKI_REFRESH slug="PAGE_SLUG">
   {"disposition":"patch","edits":[{"find":"exact current text","replaceWith":"replacement text"}],"summary":"short reason"}
   </CODEWIKI_REFRESH>
3. An unchanged Page uses:
   <CODEWIKI_REFRESH slug="PAGE_SLUG">
   {"disposition":"unchanged","summary":"why the current prose remains accurate"}
   </CODEWIKI_REFRESH>
4. Keep each result independent. Never copy prose, edits, or evidence between Pages.

Each Page below contains its own exact revision, current source, bounded stale
evidence, and localized-edit rules. Follow every instruction except its
single-Page "Return JSON only" framing; the grouped response contract above
replaces that framing.

${pages
  .map(
    ({ slug, prepared }) =>
      `## ${slug}\n\n${buildRefreshPrompt(prepared)}`,
  )
  .join("\n\n---\n\n")}`;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function extractGroupedRefreshProposals(
  stdout: string,
  expectedSlugs: readonly string[],
): Map<string, string> {
  const manifestMatch = stdout.match(/```json\s*([\s\S]*?)```/);
  let manifestSlugs = new Set<string>();
  if (manifestMatch) {
    try {
      const parsed = JSON.parse(manifestMatch[1]) as {
        pages?: Array<{ slug?: unknown }>;
      };
      manifestSlugs = new Set(
        (parsed.pages ?? [])
          .map((page) => page.slug)
          .filter((slug): slug is string => typeof slug === "string"),
      );
    } catch {
      manifestSlugs = new Set();
    }
  }

  const proposals = new Map<string, string>();
  for (const slug of expectedSlugs) {
    if (!manifestSlugs.has(slug)) continue;
    const pattern = new RegExp(
      `<CODEWIKI_REFRESH\\s+slug=["']${escapeRegExp(slug)}["']>([\\s\\S]*?)<\\/CODEWIKI_REFRESH>`,
    );
    const section = stdout.match(pattern)?.[1]?.trim();
    if (section) proposals.set(slug, section);
  }
  return proposals;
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
 * Refresh a dashboard batch with bounded shared Agent calls. Every Page still
 * re-enters {@link refreshPage} for revision binding, validation, strict hash
 * capture, locking, and atomic publication. A malformed/missing grouped member
 * receives its own one-shot localized repair retry without affecting siblings.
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

  for (const slug of slugs) {
    const prepared = await prepareRefresh({
      slug,
      cwd: opts.cwd,
      wikiDir: opts.wikiDir,
      git: opts.git,
    });
    if ("rawSource" in prepared) preparedBySlug.set(slug, prepared);
    else results.set(slug, prepared);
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
      for (const { slug } of group) results.set(slug, { status: "cancelled" });
      continue;
    }

    if (group.length === 1) {
      const { slug } = group[0];
      results.set(
        slug,
        await refreshPage({
          slug,
          agent,
          cwd: opts.cwd,
          wikiDir: opts.wikiDir,
          git: opts.git,
          now: opts.now,
          abortSignal: opts.abortSignal,
          onAgentChunk: opts.onAgentChunk,
        }),
      );
      continue;
    }

    const response = await agent.invoke(groupedRefreshPrompt(group), {
      cwd: opts.cwd,
      signal: opts.abortSignal,
      onChunk: opts.onAgentChunk,
    });
    if (opts.abortSignal?.aborted || response.code === 143) {
      for (const { slug } of group) results.set(slug, { status: "cancelled" });
      continue;
    }
    if (response.code !== 0) {
      const reason =
        response.stderr ||
        `Grouped refresh Agent exited with non-zero code ${String(response.code)}.`;
      for (const { slug } of group) {
        results.set(slug, {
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
      results.set(
        slug,
        await refreshPage({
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
        }),
      );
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
      try {
        await validatePageCompiles(captured.source);
      } catch (err) {
        return {
          status: "invalid",
          errors: [
            `Page does not compile: ${err instanceof Error ? err.message : String(err)}`,
          ],
        };
      }
      await writePage(opts.slug, captured.source, {
        wikiDir: opts.wikiDir,
        overwrite: true,
      });
      await writeRoutingMap(opts.wikiDir).catch(() => {});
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
