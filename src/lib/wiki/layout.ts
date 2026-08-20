/**
 * The `.codewiki/` directory layout. Every path CodeWiki mints inside the wiki
 * dir is declared here, so no other module (and no *sibling* module — see
 * `projects/registry.ts`'s lock probe) hard-codes the internal file layout.
 *
 * Committed artifacts (the `.mdx` pages, the routing map, the survey, the
 * clusters partition) sit at the top level of the wiki dir; most runtime state
 * (budget/cache locks) lives under `.locks/`, while the global expand/write
 * lease is machine-local so a migration cannot move it away from a writer.
 */

import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

// The `.codewiki` literal (and the client-safe page-file label) live in
// page-location.ts, free of node:* imports; re-exported here so every existing
// `import { WIKI_DIR }` keeps working.
export { WIKI_DIR, pageFileLabel } from "./page-location";

/** The committed routing map (ADR-0013) — the derived index of the whole wiki. */
export const ROUTING_MAP_FILE = "index.json";
export function routingMapPath(wikiDir: string): string {
  return join(wikiDir, ROUTING_MAP_FILE);
}

/** The committed Survey artifact (ADR-0011), overwritten on each outline run. */
export const SURVEY_FILE = ".survey.md";
export function surveyPath(wikiDir: string): string {
  return join(wikiDir, SURVEY_FILE);
}

/** The committed file→Area partition artifact (ADR-0022). */
export const CLUSTERS_FILE = ".clusters.json";
export function clustersPath(wikiDir: string): string {
  return join(wikiDir, CLUSTERS_FILE);
}

/** Runtime-state directory: lock + budget live here, never committed. */
export function locksDir(wikiDir: string): string {
  return join(wikiDir, ".locks");
}

/**
 * Derived-cache directory: content-addressed artifacts rebuildable from source,
 * never committed (a dot-dir under the wiki dir, gitignored by `/.codewiki/.*`).
 */
export function cacheDir(wikiDir: string): string {
  return join(wikiDir, ".cache");
}

/** Persistent scout-result cache — one `<key>.json` per fingerprinted slice. */
export function scoutCacheDir(wikiDir: string): string {
  return join(cacheDir(wikiDir), "scouts");
}

/** Repository identity for the current committed Survey artifact. */
export function surveyCachePath(wikiDir: string): string {
  return join(cacheDir(wikiDir), "survey.json");
}

/** Fresh-wiki Area proposals bound to repository, Survey, and cluster identity. */
export function bootstrapCachePath(wikiDir: string): string {
  return join(cacheDir(wikiDir), "bootstrap.json");
}

/** Discovery Outline proposals bound to source, Survey, and wiki prompt context. */
export function discoveryCachePath(wikiDir: string): string {
  return join(cacheDir(wikiDir), "discovery.json");
}

/** Persisted source import graph bound to the repository content identity. */
export function importGraphCachePath(wikiDir: string): string {
  return join(cacheDir(wikiDir), "import-graph.json");
}

/** Bounded machine-local history of terminal Planning throughput summaries. */
export function planningRunHistoryPath(wikiDir: string): string {
  return join(cacheDir(wikiDir), "planning-runs.json");
}

/** Durable machine-local Planning proposals; never committed wiki truth. */
export function planningBacklogPath(wikiDir: string): string {
  return join(cacheDir(wikiDir), "planning-backlog.json");
}

/** Cross-process lock for Proposal queue read-modify-write cycles. */
export function planningBacklogLockDir(wikiDir: string): string {
  return join(locksDir(wikiDir), "planning-backlog");
}

/** Latest provisional scout-ahead evidence awaiting post-generation recheck. */
export function scoutAheadPath(wikiDir: string): string {
  return join(cacheDir(wikiDir), "scout-ahead.json");
}

/** Cross-batch Handoff frontier (COD-109) — operational planning state,
 * never wiki truth or Coverage input. */
export function handoffFrontierPath(wikiDir: string): string {
  return join(cacheDir(wikiDir), "handoff-frontier.json");
}

/**
 * Machine-local root for wiki locks.  The lock must not live under the wiki
 * directory itself: migration moves that directory, and a lock moved with it
 * leaves a writer holding the old path while new writers probe the new one.
 */
function wikiLockRoot(): string {
  return join(homedir(), ".codewiki", ".locks", "wiki");
}

/** Stable identity used by the external wiki lock (path spelling normalized). */
function wikiLockIdentity(wikiDir: string): string {
  return resolve(wikiDir);
}

/** The global expand write-lock directory (ADR-0020). */
export function expandLockDir(wikiDir: string): string {
  const key = createHash("sha256").update(wikiLockIdentity(wikiDir)).digest("hex");
  return join(wikiLockRoot(), key, "expand");
}

/** The cross-process expand generation-budget window (ADR-0020). */
export function expandBudgetPath(wikiDir: string): string {
  return join(locksDir(wikiDir), "expand-budget.json");
}

/** Durable machine-local no-yield slice evidence; never committed wiki truth. */
export function sliceExhaustionPath(wikiDir: string): string {
  return join(cacheDir(wikiDir), "slice-exhaustion.json");
}

/** Cross-process lock for slice-exhaustion read-modify-write cycles. */
export function sliceExhaustionLockDir(wikiDir: string): string {
  return join(locksDir(wikiDir), "slice-exhaustion");
}

/** Backwards/terminology-friendly aliases for callers that name the artifact
 * after Planning rather than after the slice it records. */
export const planningExhaustionPath = sliceExhaustionPath;
export const planningExhaustionLockDir = sliceExhaustionLockDir;

/** Durable Coverage campaign supervisor record; never committed wiki truth. */
export function coverageCampaignPath(wikiDir: string): string {
  return join(cacheDir(wikiDir), "coverage-campaign.json");
}

/** Cross-process lock for Coverage campaign singleton and reservations. */
export function coverageCampaignLockDir(wikiDir: string): string {
  return join(locksDir(wikiDir), "coverage-campaign");
}
