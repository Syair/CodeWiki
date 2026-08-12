/**
 * Scouts (COD-94, ADR-0031): the Agent lane that turns Planning slices into page
 * proposals. Each scout inspects one slice's scoped files and returns coherent
 * Flow/Module candidates, the seed gaps each addresses, and the semantic Handoffs
 * leaving the slice (the non-import crossings merge later joins into cross-Area
 * Flows). This is the *Agent* side of ADR-0031's determinism boundary — the
 * slices it consumes are built deterministically upstream; the scout output is
 * validated but not deterministic, so it is contract-tested with a fake agent.
 *
 * Concurrency is bounded independently of repository size: `runScouts` runs at
 * most `SCOUT_CONCURRENCY` (3, the existing generation concurrency) at a time,
 * reusing outline-batch's pump. A failed or cancelled scout records its failure
 * and drops out; it never halts the batch.
 */

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { z } from "zod";
import type { Agent } from "@/lib/agents";
import { generateValidatedJson } from "./agent-json";
import { extractJson } from "./extract";
import {
  MAX_SCOUT_CANDIDATES,
  MAX_SCOUT_FILES,
  MAX_SCOUT_HANDOFFS,
  ProposedPageSchema,
} from "./outline-schema";
import { TITLE_RULE_PROMPT, flagRunbookTitle } from "./title-rule";
import {
  boundScoutSliceEvidence,
  MAX_SCOUT_PROMPT_CHARS,
  MAX_SCOUT_PROMPT_TOKENS,
  MAX_SLICE_CONTEXT_FILES,
  MAX_SLICE_TARGETS,
  withinScoutBudget,
  type PlanningSlice,
} from "./planning-slices";
import {
  computeScoutCacheKey,
  computeScoutEvidenceHash,
  hashSliceFiles,
  readScoutCache,
  writeScoutCache,
} from "./scout-cache";

/** Scout concurrency — never exceeds the existing generation concurrency (ADR-0031). */
export const SCOUT_CONCURRENCY = 3;

/* ------------------------------------------------------------------------ */
/* Schema                                                                    */
/* ------------------------------------------------------------------------ */

/** A semantic Handoff a scout reports — the non-import crossing merge joins. */
export const ScoutHandoffSchema = z.object({
  /** Whether this slice *serves* the contract or *calls* it. */
  direction: z.enum(["emit", "consume"]),
  kind: z.enum(["http", "queue", "event", "command", "contract"]),
  /** Normalized identifier merge matches on, e.g. "POST /api/login", topic name. */
  key: z.string().min(1).max(1_024),
});
export type ScoutHandoff = z.infer<typeof ScoutHandoffSchema>;

/** One candidate page a scout proposes, plus the seed gaps it expects to close. */
export const ScoutCandidateSchema = ProposedPageSchema.extend({
  seed_gaps_addressed: z
    .array(z.string().min(1).max(1_024))
    .max(MAX_SCOUT_FILES)
    .default([]),
});
export type ScoutCandidateInput = z.infer<typeof ScoutCandidateSchema>;
export type ScoutCandidate = ScoutCandidateInput & { candidateId: string };

export const ScoutOutputSchema = z.object({
  candidates: z.array(ScoutCandidateSchema).max(MAX_SCOUT_CANDIDATES).default([]),
  handoffs: z.array(ScoutHandoffSchema).max(MAX_SCOUT_HANDOFFS).default([]),
});
export type ScoutOutput = z.infer<typeof ScoutOutputSchema>;
type ProcessedScoutOutput = { candidates: ScoutCandidate[]; handoffs: ScoutHandoff[] };

/** A scout's result, tagged with the slice it came from (for merge + progress). */
export type ScoutResult = {
  sliceId: string;
  kind: PlanningSlice["kind"];
  areaIds: string[];
  areaTitles: string[];
  nearbyPages: PlanningSlice["nearbyPages"];
  evidenceHash: string;
  candidates: ScoutCandidate[];
  handoffs: ScoutHandoff[];
};

function candidateId(sliceId: string, candidate: ScoutCandidateInput): string {
  const payload = JSON.stringify({
    sliceId,
    title: candidate.title.trim().toLowerCase(),
    type: candidate.type,
    gaps: [...candidate.seed_gaps_addressed].sort(),
    refs: candidate.candidate_references,
  });
  return `candidate:${createHash("sha256").update(payload, "utf8").digest("hex").slice(0, 20)}`;
}

export function extractScoutJson(stdout: string): string | null {
  return extractJson(stdout, { requiredKey: "candidates" });
}

/* ------------------------------------------------------------------------ */
/* Prompt                                                                    */
/* ------------------------------------------------------------------------ */

const fileList = (files: readonly string[]) =>
  files.length ? files.map((f) => `- ${f}`).join("\n") : "- (none)";

/**
 * Keep every Agent-facing scoped file list within the deterministic Planning
 * slice bounds. Normal buildPlanningSlices output already satisfies these
 * limits; this guard is for direct callers (and tests) that construct a slice
 * by hand. Seeds win over context, duplicate paths are removed, and the
 * original order is retained so legitimate produced slices are byte-identical.
 */
export function boundScoutFileScope(slice: PlanningSlice): Pick<PlanningSlice, "seedGaps" | "contextFiles"> {
  const seedGaps = [...new Set(slice.seedGaps)].slice(0, MAX_SLICE_TARGETS);
  const seedSet = new Set(seedGaps);
  const contextFiles = [...new Set(slice.contextFiles)]
    .filter((path) => !seedSet.has(path))
    .slice(0, MAX_SLICE_CONTEXT_FILES);
  return { seedGaps, contextFiles };
}

function scopedSlice(slice: PlanningSlice): PlanningSlice {
  const { seedGaps, contextFiles } = boundScoutFileScope(slice);
  return { ...slice, seedGaps, contextFiles };
}

export function buildScoutPrompt(input: {
  slice: PlanningSlice;
  validationErrors?: string[];
}): string {
  // Prompt/cache identity must follow the same bounded scope as the
  // repository-access policy. This also prevents a directly constructed slice
  // with thousands of paths from spending tokens before schema validation.
  const slice = scopedSlice(input.slice);
  const evidence = boundScoutSliceEvidence({
    nearbyPages: slice.nearbyPages,
    areaContext: slice.areaContext,
    planningBrief: slice.planningBrief,
  });
  const crosses =
    slice.kind === "boundary"
      ? `This is a **cross-Area boundary** between: ${slice.areaTitles.join(" ↔ ")}. Prefer a Flow that follows the behavior *across* that boundary.`
      : `This is the **area** "${slice.areaTitles[0] ?? "Unmapped community"}".`;

  const nearby = evidence.nearbyPages.length
    ? evidence.nearbyPages
        .map((p) => `- ${p.title} (${p.type}, ${p.role}) — ${p.purpose}`)
        .join("\n")
    : "- (none yet)";

  const edgeList = slice.edges.length
    ? slice.edges.map((e) => `- ${e.from} → ${e.to}`).join("\n")
    : "- (none)";

  const retry =
    input.validationErrors && input.validationErrors.length
      ? `\n\n---\n\nYour previous attempt had these problems:\n\n${input.validationErrors
          .map((e) => `- ${e}`)
          .join("\n")}\n\nRegenerate the JSON, fixing them. Fenced JSON only.`
      : "";
  const planningBrief = evidence.planningBrief
    ? `\n## Local Planning Brief\n\n\`\`\`json\n${evidence.planningBrief}\n\`\`\``
    : "";

  const prompt = `You are scouting one **planning slice** of a codebase for CodeWiki — proposing the wiki pages that document it. ${crosses}

## Target gaps (undocumented — the files this slice exists to cover)

${fileList(slice.seedGaps)}

${planningBrief}

## Context files (already-documented or neighbouring — for your understanding only; do NOT treat as targets)

${fileList(slice.contextFiles)}

## Import edges among these files

${edgeList}

## Nearby existing pages (avoid duplicating these)

${nearby}

## Your task

Inspect the target and context files. Propose the pages that would best document the **target gaps**, and report any **handoffs** — points where behavior leaves this slice through a non-import channel (an HTTP endpoint, queue topic, event, command, or shared contract). Handoffs let a later pass join this slice to others into a cross-Area Flow.

For each candidate page emit:
- **title** — ${TITLE_RULE_PROMPT}
- **type** — one of \`flow\`, \`module\`, \`glossary\`.
- **purpose** — one paragraph for a reviewer.
- **topic** — a complete instruction for the per-page generator.
- **candidate_references** — advisory citations, each \`{ "kind": "symbol"|"lines"|"file", ... }\`.
- **seed_gaps_addressed** — the subset of the target-gap paths above this page documents.

For each handoff emit \`{ "direction": "emit"|"consume", "kind": "http"|"queue"|"event"|"command"|"contract", "key": "<normalized id, e.g. POST /api/login>" }\`.

## Output discipline (strict)

Respond with **ONLY a single fenced JSON code block** — no prose.

\`\`\`json
{
  "candidates": [
    {
      "title": "Login handling",
      "type": "flow",
      "purpose": "How a login request travels from the form to the session.",
      "topic": "Document the login flow end to end.",
      "candidate_references": [{ "kind": "file", "path": "${slice.seedGaps[0] ?? "src/x.ts"}" }],
      "seed_gaps_addressed": ["${slice.seedGaps[0] ?? "src/x.ts"}"]
    }
  ],
  "handoffs": []
}
\`\`\`

Make sure the JSON parses, with no trailing commas.${retry}`;

  // Keep the final prompt (the exact value folded into the cache key) bounded
  // even for directly-constructed slices with unusually long evidence. Keep
  // the task/output contract at the tail so truncation never removes the
  // instructions that make a scout response parseable.
  if (withinScoutBudget(prompt, MAX_SCOUT_PROMPT_CHARS, MAX_SCOUT_PROMPT_TOKENS)) {
    return prompt;
  }
  const taskMarker = "\n## Your task\n";
  const taskStart = prompt.indexOf(taskMarker);
  if (taskStart >= 0) {
    const task = prompt.slice(taskStart);
    if (task.length < MAX_SCOUT_PROMPT_CHARS) {
      return `${prompt.slice(0, MAX_SCOUT_PROMPT_CHARS - task.length)}${task}`;
    }
    return task.slice(0, MAX_SCOUT_PROMPT_CHARS);
  }
  return prompt.slice(0, MAX_SCOUT_PROMPT_CHARS);
}

/* ------------------------------------------------------------------------ */
/* Single scout                                                              */
/* ------------------------------------------------------------------------ */

export type ScoutOneResult =
  | { ok: true; result: ScoutResult }
  | { ok: false; error: string };

/**
 * Drive one scout over one slice, with the shared validate/retry loop. The seed
 * gaps a candidate claims are clamped to the slice's actual seeds — a scout can
 * only take credit for gaps it was given, never invent target files (the
 * estimated-gain contract, AC).
 */
export async function proposeSliceScout(input: {
  slice: PlanningSlice;
  agent: Agent;
  cwd?: string;
  signal?: AbortSignal;
  maxAttempts?: number;
  onValidationRetry?: () => void;
}): Promise<ScoutOneResult> {
  const bounded = scopedSlice(input.slice);
  const seedSet = new Set(bounded.seedGaps);
  const allowedReferencePaths = new Set([
    ...bounded.seedGaps,
    ...bounded.contextFiles,
  ]);
  const outcome = await generateValidatedJson<ScoutOutput, ProcessedScoutOutput>({
    agent: input.agent,
    label: "Scout",
    buildPrompt: (validationErrors) =>
      buildScoutPrompt({
        slice: bounded,
        validationErrors: validationErrors.length ? validationErrors : undefined,
      }),
    extract: extractScoutJson,
    schema: ScoutOutputSchema,
    transform: (data) => {
      const titleIssues = data.candidates
        .map((c) => {
          const reason = flagRunbookTitle(c.title);
          return reason ? `title "${c.title}": ${reason}` : null;
        })
        .filter((x): x is string => x !== null);
      const referenceIssues = data.candidates.flatMap((candidate, candidateIndex) =>
        candidate.candidate_references
          .filter((reference) => !allowedReferencePaths.has(reference.path))
          .map(
            (reference) =>
              `candidates.${candidateIndex}.candidate_references: path "${reference.path}" is outside this Planning slice`,
          ),
      );
      if (titleIssues.length || referenceIssues.length) {
        return { errors: [...titleIssues, ...referenceIssues] };
      }
      // Clamp claimed gaps to the slice's real seeds.
      const candidates = data.candidates.map((c) => {
        const clamped = {
          ...c,
          seed_gaps_addressed: c.seed_gaps_addressed.filter((p) => seedSet.has(p)),
        };
        return { ...clamped, candidateId: candidateId(input.slice.id, clamped) };
      });
      return { value: { candidates, handoffs: data.handoffs } };
    },
    maxAttempts: input.maxAttempts,
    cwd: input.cwd,
    // A scout inspects only its slice: the planned seed gaps plus the context
    // files the slicer chose for it (COD-105 / ADR-0043).
    repositoryAccess: {
      mode: "scoped",
      paths: [...bounded.seedGaps, ...bounded.contextFiles],
    },
    attribution: { stage: "scout", unit: input.slice.id },
    signal: input.signal,
    onValidationRetry: input.onValidationRetry,
  });
  if (!outcome.ok) return { ok: false, error: outcome.error };
  const boundedEvidence = boundScoutSliceEvidence({
    nearbyPages: input.slice.nearbyPages,
    areaContext: input.slice.areaContext,
    planningBrief: input.slice.planningBrief,
  });
  return {
    ok: true,
    result: {
      sliceId: input.slice.id,
      kind: input.slice.kind,
      areaIds: input.slice.areaIds,
      areaTitles: input.slice.areaTitles,
      nearbyPages: boundedEvidence.nearbyPages,
      evidenceHash: "",
      candidates: outcome.value.candidates,
      handoffs: outcome.value.handoffs,
    },
  };
}

/* ------------------------------------------------------------------------ */
/* Cache wrapper                                                             */
/* ------------------------------------------------------------------------ */

/** A drop-in for {@link proposeSliceScout} — the seam `runScouts` invokes. */
export type ProposeSliceScout = typeof proposeSliceScout;

/**
 * A cached result written before the reference-scope gate existed may cite
 * paths outside the slice; merge hard-fails those (COD-108), so such an entry
 * must read as a miss and re-scout, never be replayed.
 */
function withinSliceScope(result: ScoutResult, slice: PlanningSlice): boolean {
  const bounded = boundScoutFileScope(slice);
  const allowed = new Set([...bounded.seedGaps, ...bounded.contextFiles]);
  return result.candidates.every((candidate) =>
    candidate.candidate_references.every((reference) => allowed.has(reference.path)),
  );
}

export async function scoutEvidenceHashForSlice(
  slice: PlanningSlice,
  cwd: string,
): Promise<string> {
  const boundedScope = boundScoutFileScope(slice);
  const boundedEvidence = boundScoutSliceEvidence({
    nearbyPages: slice.nearbyPages,
    areaContext: slice.areaContext,
    planningBrief: slice.planningBrief,
  });
  const scopedFiles = [...boundedScope.seedGaps, ...boundedScope.contextFiles];
  const fileHashes = await hashSliceFiles(scopedFiles, (path) =>
    readFile(join(cwd, path), "utf8"),
  );
  return computeScoutEvidenceHash({
    fileHashes,
    areaContext: boundedEvidence.areaContext,
    nearbyPages: boundedEvidence.nearbyPages,
  });
}

/**
 * Wrap a scout `propose` function with the persistent content-addressed cache
 * (`scout-cache.ts`). On each call it fingerprints the slice — the exact prompt,
 * the bound agent+model, and a content hash of every scoped file — and returns
 * the prior `ScoutResult` with **no agent call** on a hit. On a miss it delegates
 * to `inner` and stores a successful result; failures are never cached (a scout
 * that errored should be retried next run, mirroring `compile-cache.ts`).
 *
 * The identity fields (`sliceId`/`kind`/`areaTitles`) are re-stamped from the
 * live slice on a hit, so a reused proposal always carries the current slice's
 * labels even if the cache scheme's id derivation ever shifts.
 */
export function withScoutCache(
  inner: ProposeSliceScout,
  opts: {
    dir: string;
    /** `sliceId` lets telemetry attribute the avoided invocation (COD-106). */
    onCache?: (result: "hit" | "miss", sliceId: string) => void;
  },
): ProposeSliceScout {
  return async (input) => {
    const root = input.cwd ?? process.cwd();
    const boundedEvidence = boundScoutSliceEvidence({
      nearbyPages: input.slice.nearbyPages,
      areaContext: input.slice.areaContext,
      planningBrief: input.slice.planningBrief,
    });
    const evidenceHash = await scoutEvidenceHashForSlice(input.slice, root);
    const key = computeScoutCacheKey({
      prompt: buildScoutPrompt({ slice: input.slice }),
      evidenceHash,
      agentId: input.agent.id,
      model: input.agent.model,
      effort: input.agent.effort,
    });

    const cached = await readScoutCache(opts.dir, key);
    if (cached && withinSliceScope(cached, input.slice)) {
      opts.onCache?.("hit", input.slice.id);
      return {
        ok: true,
        result: {
          ...cached,
          sliceId: input.slice.id,
          kind: input.slice.kind,
          areaIds: input.slice.areaIds,
          areaTitles: input.slice.areaTitles,
          nearbyPages: boundedEvidence.nearbyPages,
          evidenceHash,
        },
      };
    }

    opts.onCache?.("miss", input.slice.id);
    const outcome = await inner(input);
    if (!outcome.ok) return outcome;
    const stamped = {
      ...outcome.result,
      nearbyPages: boundedEvidence.nearbyPages,
      evidenceHash,
    };
    await writeScoutCache(opts.dir, key, stamped);
    return { ok: true, result: stamped };
  };
}

/* ------------------------------------------------------------------------ */
/* Bounded-parallel runner                                                   */
/* ------------------------------------------------------------------------ */

export type ScoutProgress =
  | { sliceId: string; status: "running" }
  | { sliceId: string; status: "done"; candidates: number }
  | { sliceId: string; status: "failed"; error: string };

export type RunScoutsResult = {
  results: ScoutResult[];
  failures: { sliceId: string; error: string }[];
};

/**
 * Run scouts over the selected slices with bounded concurrency (≤
 * `concurrency`, default `SCOUT_CONCURRENCY`). Mirrors outline-batch's pump: at
 * most N in flight, the next launches as one settles. A failed scout is recorded
 * and skipped; the batch continues. An aborted signal stops launching new scouts
 * and returns whatever completed.
 */
export async function runScouts(input: {
  slices: readonly PlanningSlice[];
  agent: Agent;
  cwd?: string;
  signal?: AbortSignal;
  concurrency?: number;
  onProgress?: (p: ScoutProgress) => void;
  onValidationRetry?: () => void;
  propose?: typeof proposeSliceScout;
}): Promise<RunScoutsResult> {
  const {
    slices,
    agent,
    cwd,
    signal,
    onProgress,
    propose = proposeSliceScout,
  } = input;
  const concurrency = Math.max(1, input.concurrency ?? SCOUT_CONCURRENCY);

  const results: ScoutResult[] = [];
  const failures: { sliceId: string; error: string }[] = [];

  let cursor = 0;
  const inFlight = new Set<Promise<void>>();

  const launchNext = (): boolean => {
    if (signal?.aborted) return false;
    if (cursor >= slices.length) return false;
    const slice = slices[cursor++];
    onProgress?.({ sliceId: slice.id, status: "running" });
    const p = propose({ slice, agent, cwd, signal, onValidationRetry: input.onValidationRetry })
      .then((r) => {
        if (r.ok) {
          results.push(r.result);
          onProgress?.({
            sliceId: slice.id,
            status: "done",
            candidates: r.result.candidates.length,
          });
        } else {
          failures.push({ sliceId: slice.id, error: r.error });
          onProgress?.({ sliceId: slice.id, status: "failed", error: r.error });
        }
      })
      .finally(() => {
        inFlight.delete(p);
      });
    inFlight.add(p);
    return true;
  };

  for (let i = 0; i < concurrency; i++) if (!launchNext()) break;

  while (inFlight.size > 0) {
    await Promise.race(inFlight);
    while (inFlight.size < concurrency) if (!launchNext()) break;
  }

  return { results, failures };
}
