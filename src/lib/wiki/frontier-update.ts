/**
 * The Agent-adjacent half of the Handoff frontier (COD-109): folding a
 * completed run's scout Handoffs into the persisted frontier, and the ONE
 * bounded semantic comparison for evidence-backed alias pairs. Kept apart
 * from `handoff-frontier.ts` so the frontier core stays pure.
 *
 * Alias resolution is best-effort: a failed or cancelled comparison returns
 * no matches and the pairs simply wait for a future run — it can never fail
 * a Planning run.
 */

import { z } from "zod";
import type { Agent } from "@/lib/agents";
import { generateValidatedJson } from "./agent-json";
import { extractJson } from "./extract";
import type { PlanningSlice } from "./planning-slices";
import type { ScoutResult } from "./scout-run";
import {
  completeFrontierBatch,
  newBatchRunId,
  type AliasPair,
  type BatchRunId,
} from "./handoff-frontier";

const AliasVerdictSchema = z.object({
  matches: z.array(
    z.object({
      pair: z.number().int().min(0),
      same: z.boolean(),
    }),
  ),
});

export function buildAliasPrompt(input: {
  pairs: readonly AliasPair[];
  validationErrors?: string[];
}): string {
  const rows = input.pairs
    .map(
      ({ a, b }, index) =>
        `${index}. kind \`${a.kind}\`\n   A: \`${a.key}\` (${a.direction}, areas: ${a.sourceAreaIds.join(", ") || "?"}; evidence: ${a.citedPaths.join(", ") || "-"})\n   B: \`${b.key}\` (${b.direction}, areas: ${b.sourceAreaIds.join(", ") || "?"}; evidence: ${b.citedPaths.join(", ") || "-"})`,
    )
    .join("\n");
  const retry =
    input.validationErrors && input.validationErrors.length
      ? `\n\n---\n\nYour previous attempt had these problems:\n\n${input.validationErrors
          .map((e) => `- ${e}`)
          .join("\n")}\n\nRegenerate the JSON, fixing them. Fenced JSON only.`
      : "";
  return `You are comparing endpoint keys from CodeWiki's planning frontier. For each numbered pair below, decide whether key A and key B name the SAME concrete endpoint (one emits it, one consumes it) or different endpoints. Judge only from the keys and evidence shown — do not assume unstated context. When unsure, answer false.

${rows}

Respond with **ONLY a single fenced JSON code block**:

\`\`\`json
{ "matches": [ { "pair": 0, "same": false } ] }
\`\`\`

One verdict object per pair, in order. No trailing commas.${retry}`;
}

/** Run the bounded semantic alias comparison — one no-tools call, hard-capped
 * pairs, verdicts validated against the supplied pair indexes. */
export async function resolveFrontierAliases(input: {
  pairs: readonly AliasPair[];
  agent: Agent;
  signal?: AbortSignal;
}): Promise<{ aId: string; bId: string }[]> {
  if (input.pairs.length === 0 || input.signal?.aborted) return [];
  const outcome = await generateValidatedJson<
    z.infer<typeof AliasVerdictSchema>,
    { aId: string; bId: string }[]
  >({
    agent: input.agent,
    label: "Frontier alias",
    buildPrompt: (validationErrors) =>
      buildAliasPrompt({
        pairs: input.pairs,
        validationErrors: validationErrors.length ? validationErrors : undefined,
      }),
    extract: (stdout) => extractJson(stdout, { requiredKey: "matches" }),
    schema: AliasVerdictSchema,
    transform: (data) => {
      const outOfRange = data.matches.filter((m) => m.pair >= input.pairs.length);
      if (outOfRange.length) {
        return {
          errors: outOfRange.map((m) => `matches: pair index ${m.pair} does not exist`),
        };
      }
      return {
        value: data.matches
          .filter((m) => m.same)
          .map((m) => ({
            aId: input.pairs[m.pair].a.id,
            bId: input.pairs[m.pair].b.id,
          })),
      };
    },
    maxAttempts: 2,
    repositoryAccess: { mode: "none" },
    attribution: { stage: "frontier" },
    signal: input.signal,
  });
  return outcome.ok ? outcome.value : [];
}

/**
 * The Agent adapter for batch completion: hands
 * {@link completeFrontierBatch} the one seam it leaves open — the bounded
 * semantic alias comparison — and lets the frontier module own the sequence
 * and the persistence (COD-168).
 *
 * `runId` is the identity minted when this batch was *prepared*, so both
 * halves stamp the same observation. It is optional only because a caller
 * with no prepared run (a completion-only path, or an older resumed run whose
 * state predates COD-168) must still be able to fold its Handoffs in; minting
 * a fresh id there is strictly better than dropping the evidence.
 */
export async function updateFrontierAfterScouts(input: {
  wikiDir: string;
  cwd: string;
  runId?: BatchRunId;
  scouts: readonly ScoutResult[];
  slices: readonly PlanningSlice[];
  agent: Agent;
  signal?: AbortSignal;
}): Promise<void> {
  await completeFrontierBatch({
    wikiDir: input.wikiDir,
    cwd: input.cwd,
    runId: input.runId ?? newBatchRunId(),
    scouts: input.scouts,
    slices: input.slices,
    signal: input.signal,
    resolveAliases: (pairs) =>
      resolveFrontierAliases({ pairs, agent: input.agent, signal: input.signal }),
  });
}
