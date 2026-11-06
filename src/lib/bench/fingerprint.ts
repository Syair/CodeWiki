/**
 * Run identity and comparability (COD-205).
 *
 * A fingerprint has two halves and they answer different questions:
 *
 *   - **environment** — must match exactly, or the two runs answered different
 *     questions and cannot be lined up at all.
 *   - **treatment** — the variables under experiment. Differences here are the
 *     entire point.
 *
 * Collapsing them into one flat comparison produces the useless verdict
 * "configuration differs, results incomparable" for every experiment ever run.
 *
 * Pure functions only: callers read files and pass contents in.
 */

import { createHash } from "node:crypto";

import type { AskEvidenceOptions } from "@/lib/evidence/ask-evidence";
import { EVIDENCE_PACK_VERSION, resolveEvidenceConfig } from "@/lib/evidence/pack";
import { DEFAULT_RETRIEVAL_STRATEGY, STRATEGY_IDENTITY } from "@/lib/evidence/retrieval";
import { DEFAULT_WIKI_CANDIDATE_CAP } from "@/lib/evidence/wiki-candidates";

import type {
  BenchEvidenceTreatment,
  BenchFingerprint,
  BenchManifest,
  BenchTreatment,
  ComparabilityVerdict,
} from "./types";

/**
 * 64 bits of SHA-256. These digests establish identity among a few hundred
 * runs, not integrity against an adversary, and they are printed in reports and
 * compared by eye — a full 64-char hash would cost readability for a collision
 * margin nothing here needs.
 */
const DIGEST_CHARS = 16;

/** A NUL prefix keeps this distinct from any JSON a real value serializes to. */
const UNDEFINED_SENTINEL = "\u0000undefined";

/**
 * Sort object keys recursively, leave arrays alone.
 *
 * The asymmetry is the whole point: object key order is an artifact of how the
 * YAML happened to be written, while array order carries meaning (a read
 * sequence, an ordered gold list). Keys are ordered by code point rather than
 * `localeCompare`, which is locale-dependent — CI runs Ubuntu *and* Windows,
 * and a digest that disagrees between them would sever the result history for
 * no reason at all.
 */
function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value === null || typeof value !== "object") return value;

  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

  return Object.fromEntries(entries.map(([k, v]) => [k, canonicalize(v)]));
}

/**
 * A stable digest of arbitrary structured data.
 *
 * Canonical: object key order cannot change the digest, so reformatting the
 * manifest does not sever its result history. An explicit `null` stays distinct
 * from an absent key, because "unset" and "set to nothing" are different
 * configurations.
 */
export function digestValue(value: unknown): string {
  const json = JSON.stringify(canonicalize(value)) ?? UNDEFINED_SENTINEL;
  return createHash("sha256").update(json).digest("hex").slice(0, DIGEST_CHARS);
}

/** A qa case's annotation, which describes the question rather than changing it. */
const ANNOTATION_FIELDS = ["kind", "difficulty", "reason"] as const;

/**
 * The environment-side identity of a manifest: anchor sha, every case's gold,
 * and each diff case's sha pair, in one field. A case's annotation is left
 * out, so labelling a question's kind does not sever its result history.
 */
export function digestManifest(manifest: BenchManifest): string {
  const cases = manifest.cases.map((c) => {
    const copy: Record<string, unknown> = { ...c };
    for (const field of ANNOTATION_FIELDS) delete copy[field];
    return copy;
  });
  return digestValue({ ...manifest, cases });
}

/**
 * Digest the prompt *template* sources — `prompts.ts`, `authoring-guide.ts`,
 * `refresh-prompt.ts`. Contents are passed in; reading them is the caller's job.
 *
 * Sorted by path first, because the read order is a property of the caller's
 * loop rather than of the prompts. Adding or removing a template changes the
 * digest: the set of templates is as much a part of the configuration as their
 * wording.
 *
 * This is the gap COD-205 exists to close: nothing in the repo versions or
 * hashes a prompt today, so a reworded authoring guide would silently
 * invalidate a baseline with no signal at all.
 */
export function digestPromptTemplates(
  sources: readonly { path: string; contents: string }[],
): string {
  const ordered = [...sources]
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    .map(({ path, contents }) => ({ path, contents }));

  return digestValue(ordered);
}

/**
 * The `repositoryTools` half of a treatment (COD-211), or why a run cannot
 * have it. Only an Agent the native runtime drives declares CodeWiki's
 * repository tools; a CLI Agent brings its own. Recording `symbols` for one
 * would label a run of the baseline configuration as the experiment, and
 * {@link compareFingerprints} would name a difference nothing applied.
 */
export function repositoryToolsTreatment(
  tools: "baseline" | "symbols",
  agent: { id: string; nativeRuntime: boolean },
): { ok: true; treatment: Pick<BenchTreatment, "repositoryTools"> } | { ok: false; message: string } {
  if (tools === "baseline") return { ok: true, treatment: {} };
  if (!agent.nativeRuntime) {
    return {
      ok: false,
      message: `--tools ${tools} needs an Agent on the native runtime; "${agent.id}" is a CLI Agent and declares its own tools`,
    };
  }
  return { ok: true, treatment: { repositoryTools: tools } };
}

/** The EvidencePack configuration a qa pack is built under, as a treatment records it (COD-204). */
export function evidenceTreatment(options: AskEvidenceOptions): BenchEvidenceTreatment {
  const strategy = STRATEGY_IDENTITY[options.strategy ?? DEFAULT_RETRIEVAL_STRATEGY];
  return {
    version: EVIDENCE_PACK_VERSION,
    workflows: ["qa"],
    retrieval: strategy.name,
    retrievalVersion: strategy.version,
    candidateCap: options.candidateCap ?? DEFAULT_WIKI_CANDIDATE_CAP,
    ...resolveEvidenceConfig(options.config),
  };
}

/**
 * Field names whose values differ, compared by digest so a difference nested
 * inside `agent` or `budgets` surfaces as that top-level name — the granularity
 * a reader wants: "the agent changed", not "agent.model changed".
 */
function differingKeys(a: object, b: object): string[] {
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const keys = [...new Set([...Object.keys(left), ...Object.keys(right)])].sort();

  return keys.filter((key) => digestValue(left[key]) !== digestValue(right[key]));
}

/**
 * Decide whether two runs may be compared, and name what differs.
 *
 * Environment mismatch ⇒ `comparable: false`, listing the offending fields.
 * Otherwise ⇒ `comparable: true`, listing the treatment fields that differ —
 * which is the experiment's own description of itself.
 */
export function compareFingerprints(
  a: BenchFingerprint,
  b: BenchFingerprint,
): ComparabilityVerdict {
  const differingEnvironment = differingKeys(a.environment, b.environment);
  if (differingEnvironment.length > 0) {
    return { comparable: false, differingEnvironment };
  }

  return {
    comparable: true,
    differingTreatment: differingKeys(a.treatment, b.treatment),
  };
}
