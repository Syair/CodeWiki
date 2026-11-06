/**
 * The `.codewiki/` directory layout. Every path CodeWiki mints inside the wiki
 * dir is declared here, so no other module (and no *sibling* module — see
 * `projects/registry.ts`'s lock probe) hard-codes the internal file layout.
 *
 * Committed artifacts (the `.mdx` pages, the routing map, the survey, the
 * clusters partition, and the `.gitignore`/`.gitattributes` hygiene files)
 * sit at the top level of the wiki dir; most runtime state (budget/cache
 * locks) lives under `.locks/`, while the global expand/write lease is
 * machine-local so a migration cannot move it away from a writer.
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

/**
 * The wiki dir's own ignore and attribute files. CodeWiki keeps a marked block
 * in each (`wiki-dir-hygiene.ts`, ADR-0023 amendment) so the dir is portable:
 * the rules travel with the wiki whether it sits in a code repository or is a
 * repository of its own.
 */
export const WIKI_GITIGNORE_FILE = ".gitignore";
export function wikiGitignorePath(wikiDir: string): string {
  return join(wikiDir, WIKI_GITIGNORE_FILE);
}

export const WIKI_GITATTRIBUTES_FILE = ".gitattributes";
export function wikiGitattributesPath(wikiDir: string): string {
  return join(wikiDir, WIKI_GITATTRIBUTES_FILE);
}

/** Runtime-state directory: lock + budget live here, never committed. */
export function locksDir(wikiDir: string): string {
  return join(wikiDir, ".locks");
}

/**
 * Derived-cache directory: content-addressed artifacts rebuildable from source,
 * never committed. Its own `.gitignore` ignores it; so does the wiki dir's
 * hygiene block (`/.cache/`). Writers keyed by the wiki dir create it through
 * `ensureWikiCacheDir`.
 */
export function cacheDir(wikiDir: string): string {
  return join(wikiDir, ".cache");
}

/**
 * The cache directory's own ignore file (`*`). It keeps `.cache/` out of
 * `git status` even in a wiki dir whose `.gitignore` has no hygiene block yet
 * (`ensureWikiCacheDir`, ADR-0023 amendment).
 */
export function cacheGitignorePath(wikiDir: string): string {
  return join(cacheDir(wikiDir), ".gitignore");
}

/**
 * The machine-local trust key for the committed routing map (ADR-0013
 * amendment): which page metadata the current `index.json` bytes were last
 * verified against. It carries stat times and an absolute path, which is
 * exactly why it lives here and not in the committed map.
 */
export function routingMapKeyPath(wikiDir: string): string {
  return join(cacheDir(wikiDir), "routing-map.key");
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

/** Cross-process lock for run-history read-modify-write cycles. */
export function planningRunHistoryLockDir(wikiDir: string): string {
  return join(locksDir(wikiDir), "planning-runs");
}

/** Durable machine-local Planning proposals; never committed wiki truth. */
export function planningBacklogPath(wikiDir: string): string {
  return join(cacheDir(wikiDir), "planning-backlog.json");
}

/** Cross-process lock for Proposal queue read-modify-write cycles. */
export function planningBacklogLockDir(wikiDir: string): string {
  return join(locksDir(wikiDir), "planning-backlog");
}

/** Cross-batch Handoff frontier (COD-109) — operational planning state,
 * never wiki truth or Coverage input. */
export function handoffFrontierPath(wikiDir: string): string {
  return join(cacheDir(wikiDir), "handoff-frontier.json");
}

/** Cross-process lock for Handoff-frontier read-modify-write cycles. */
export function handoffFrontierLockDir(wikiDir: string): string {
  return join(locksDir(wikiDir), "handoff-frontier");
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

/**
 * The wiki write-lock directory (ADR-0020). The leaf keeps the `expand` name
 * of the retired flow that introduced the lock: a process still running an
 * older CodeWiki contends on this exact path, so renaming it would let two
 * versions write one wiki at once.
 */
export function wikiWriteLockDir(wikiDir: string): string {
  const key = createHash("sha256").update(wikiLockIdentity(wikiDir)).digest("hex");
  return join(wikiLockRoot(), key, "expand");
}
