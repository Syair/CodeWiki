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

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { Agent } from "@/lib/agents";
import { generateValidatedJson } from "./agent-json";
import { extractJson } from "./extract";
import { hashSliceFiles } from "./scout-cache";
import type { PlanningSlice } from "./planning-slices";
import type { ScoutResult } from "./scout-run";
import {
  aliasCandidatePairs,
  applyAliasMatches,
  markProposedGroups,
  matchExactFrontier,
  readHandoffFrontier,
  recordScoutHandoffs,
  writeHandoffFrontier,
  type AliasPair,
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
 * Fold one completed run into the frontier: record the scouts' semantic
 * Handoffs, match exact keys mechanically, resolve bounded alias pairs, and
 * mark the run's scheduled frontier boundary slices proposed. Persisted only
 * when the run was not cancelled — a cancelled run leaves the prior frontier
 * intact and every workflow still eligible.
 */
export async function updateFrontierAfterScouts(input: {
  wikiDir: string;
  cwd: string;
  scouts: readonly ScoutResult[];
  slices: readonly PlanningSlice[];
  agent: Agent;
  signal?: AbortSignal;
}): Promise<void> {
  if (input.signal?.aborted) return;
  const frontier = await readHandoffFrontier(input.wikiDir);
  const slicesById = new Map(input.slices.map((slice) => [slice.id, slice]));
  const citedPaths = [
    ...new Set(input.scouts.flatMap((scout) => slicesById.get(scout.sliceId)?.seedGaps ?? [])),
  ];
  const hashes = await hashSliceFiles(citedPaths, (path) =>
    readFile(join(input.cwd, path), "utf8"),
  );
  const hashOf = (path: string) => hashes[path] ?? "∅";
  recordScoutHandoffs({
    frontier,
    runId: `run-${Date.now()}`,
    hashOf,
    scouts: input.scouts,
    slicesById,
  });
  matchExactFrontier(frontier);
  const pairs = aliasCandidatePairs(frontier);
  if (pairs.length > 0) {
    const confirmed = await resolveFrontierAliases({
      pairs,
      agent: input.agent,
      signal: input.signal,
    });
    applyAliasMatches(frontier, confirmed);
  }
  markProposedGroups(
    frontier,
    input.slices.map((slice) => slice.id),
  );
  if (input.signal?.aborted) return;
  await writeHandoffFrontier(input.wikiDir, frontier);
}
