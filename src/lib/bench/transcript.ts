/**
 * The opt-in transcript and the retention of local bench artifacts (COD-209).
 *
 * A transcript holds what the trace never may: prompts, answers, stderr. That
 * makes it the one bench artifact a credential could reach, through a provider
 * error that echoes a header or an Agent that printed its environment, so every
 * body is redacted on the way to disk. Pure: the runner owns the files.
 */

import type { AgentResult } from "@/lib/agents/agent";

/** Local run directories each artifact tree keeps; older ones are pruned. */
export const DEFAULT_RETAINED_RUNS = 20;

export const REDACTED = "[REDACTED]";

/**
 * Credential shapes redacted whatever their source. Deliberately narrow, so a
 * hash or an identifier in source text survives: provider keys (`sk-…`) and
 * bearer headers.
 */
const SECRET_PATTERNS: readonly RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{16,}/g,
  /\bBearer\s+[A-Za-z0-9._~+/-]{16,}=*/gi,
];

/** Known values shorter than this are too likely to collide with ordinary text. */
const MIN_KNOWN_SECRET_CHARS = 8;

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Replace every known credential value, then every credential-shaped string.
 * Known values go first, so a key with no recognizable shape is still caught.
 */
export function redactSecrets(text: string, knownSecrets: readonly string[]): string {
  let out = text;
  const known = [...new Set(knownSecrets.map((s) => s.trim()))]
    .filter((s) => s.length >= MIN_KNOWN_SECRET_CHARS)
    // Longest first, so a secret that contains another is replaced whole.
    .sort((a, b) => b.length - a.length);
  for (const secret of known) {
    out = out.replace(new RegExp(escapeRegExp(secret), "g"), REDACTED);
  }
  for (const pattern of SECRET_PATTERNS) out = out.replace(pattern, REDACTED);
  return out;
}

export type TranscriptInvocation = {
  prompt: string;
  result: Pick<AgentResult, "code" | "stdout" | "stderr">;
};

/** One trial's full exchange, redacted. */
export function renderTranscript(
  invocations: readonly TranscriptInvocation[],
  knownSecrets: readonly string[],
): string {
  const body = invocations.flatMap((inv, i) => [
    `=== invocation ${i + 1} · exit ${inv.result.code} ===`,
    "--- prompt ---",
    inv.prompt,
    "--- stdout ---",
    inv.result.stdout,
    "--- stderr ---",
    inv.result.stderr,
    "",
  ]);
  return redactSecrets(body.join("\n"), knownSecrets);
}

/**
 * The run directories past the newest `keep`, oldest first. Ordered by
 * modification time rather than name, because bench and seed runs share the
 * transcript tree under differently shaped ids.
 */
export function runsToPrune(
  runs: readonly { name: string; mtimeMs: number }[],
  keep: number,
): string[] {
  const newestFirst = [...runs].sort(
    (a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name),
  );
  return newestFirst
    .slice(Math.max(0, keep))
    .reverse()
    .map((run) => run.name);
}
