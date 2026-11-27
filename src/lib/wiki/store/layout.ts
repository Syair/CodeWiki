/**
 * The wiki-dir layout. Every path CodeWiki mints inside the wiki dir is
 * declared here, so no other module (and no *sibling* module, such as the
 * project registry's wiki migration) hard-codes the internal file layout.
 *
 * {@link WIKI_ARTIFACTS} is the manifest of every top-level name CodeWiki
 * writes, committed or machine-local. The committed ones are the wiki's
 * shared truth: `codewiki pr` stages them and nothing else (pr-allowlist.ts).
 * The machine-local ones are what the hygiene `.gitignore` block ignores
 * (wiki-dir-hygiene.ts). Most runtime state (budget/cache locks) lives under
 * `.locks/`, while the global write lease is machine-local outside the wiki
 * dir so a migration cannot move it away from a writer.
 */

import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import { userStateLockDir } from "@/lib/util/user-state";
import { ROUTING_MAP_FILE, WIKI_DIR } from "../../../../bin/wiki-dir.mjs";

export { ROUTING_MAP_FILE, WIKI_DIR };

/** A Page's file extension: Pages are flat `<slug>.mdx` files. */
export const PAGE_FILE_EXTENSION = ".mdx";

/** A Page's file name inside the wiki dir, as the Routing map records it. */
export function pageFileName(slug: string): string {
  return `${slug}${PAGE_FILE_EXTENSION}`;
}

export function pagePath(wikiDir: string, slug: string): string {
  return join(wikiDir, pageFileName(slug));
}

/** The committed routing map — the derived index of the whole wiki. */
export function routingMapPath(wikiDir: string): string {
  return join(wikiDir, ROUTING_MAP_FILE);
}

/** The Wiki policy: the settings everyone sharing the wiki agrees on. */
export const WIKI_POLICY_FILE = "policy.json";
export function wikiPolicyPath(wikiDir: string): string {
  return join(wikiDir, WIKI_POLICY_FILE);
}

/**
 * The Feature map: the authored artifact that owns the app's Features. Wiki
 * truth like the Pages, and never a Page: the Page walk reads `.mdx` only.
 */
const FEATURE_MAP_FILE = "feature-map.json";
export function featureMapPath(wikiDir: string): string {
  return join(wikiDir, FEATURE_MAP_FILE);
}

/**
 * Where each dissolved Page went (page-successors.ts): wiki truth, since no
 * Page on disk says it any more once the change lands.
 */
const PAGE_SUCCESSORS_FILE = "page-successors.json";
export function pageSuccessorsPath(wikiDir: string): string {
  return join(wikiDir, PAGE_SUCCESSORS_FILE);
}

/** The committed Survey artifact, overwritten on each outline run. */
const SURVEY_FILE = ".survey.md";
export function surveyPath(wikiDir: string): string {
  return join(wikiDir, SURVEY_FILE);
}

/** The committed file→Area partition artifact. */
export const CLUSTERS_FILE = ".clusters.json";
export function clustersPath(wikiDir: string): string {
  return join(wikiDir, CLUSTERS_FILE);
}

/**
 * The wiki dir's own ignore and attribute files. CodeWiki keeps a marked block
 * in each (`wiki-dir-hygiene.ts`) so the dir is portable:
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

const LOCKS_DIR = ".locks";
const CACHE_DIR = ".cache";

/**
 * The suffix of an `atomicReplace` staging sibling, which a kill mid-write can
 * orphan beside the file it was replacing.
 */
const STAGING_FILE_SUFFIX = ".tmp";

/**
 * One top-level name in a wiki dir that CodeWiki writes.
 *
 * - `file`, `dir`: that exact name.
 * - `suffix`: any longer name ending so (`<slug>.mdx`, `<name>.tmp`). A page
 *   name matches lexically here; whether its stem is a valid slug is the Page
 *   reader's question.
 *
 * `committed` artifacts are wiki truth, shared by everyone on the wiki; the
 * rest are machine-local and never committed.
 */
type WikiArtifact =
  | { kind: "file"; name: string; committed: boolean }
  | { kind: "dir"; name: string; committed: boolean }
  | { kind: "suffix"; suffix: string; committed: boolean };

/** Every top-level name CodeWiki writes into a wiki dir: the manifest. */
export const WIKI_ARTIFACTS: readonly WikiArtifact[] = [
  { kind: "suffix", suffix: PAGE_FILE_EXTENSION, committed: true },
  { kind: "file", name: ROUTING_MAP_FILE, committed: true },
  { kind: "file", name: WIKI_POLICY_FILE, committed: true },
  { kind: "file", name: FEATURE_MAP_FILE, committed: true },
  { kind: "file", name: PAGE_SUCCESSORS_FILE, committed: true },
  { kind: "file", name: WIKI_GITIGNORE_FILE, committed: true },
  { kind: "file", name: WIKI_GITATTRIBUTES_FILE, committed: true },
  // Committed audit trails, never ignored.
  { kind: "file", name: SURVEY_FILE, committed: true },
  { kind: "file", name: CLUSTERS_FILE, committed: true },
  { kind: "dir", name: CACHE_DIR, committed: false },
  { kind: "dir", name: LOCKS_DIR, committed: false },
  { kind: "suffix", suffix: STAGING_FILE_SUFFIX, committed: false },
];

/**
 * The manifest entry a top-level wiki-dir entry `name` is, or null when
 * CodeWiki never writes that name (another tool's file, a stray draft).
 */
export function wikiArtifactOf(name: string): WikiArtifact | null {
  return (
    WIKI_ARTIFACTS.find((artifact) =>
      artifact.kind === "suffix"
        ? name.endsWith(artifact.suffix) && name.length > artifact.suffix.length
        : name === artifact.name,
    ) ?? null
  );
}

/**
 * An artifact's pattern in the wiki dir's ignore/attribute files, relative to
 * the wiki dir: anchored for a name, a glob for a suffix, with a trailing `/`
 * for a directory.
 */
export function wikiArtifactPattern(artifact: WikiArtifact): string {
  switch (artifact.kind) {
    case "file":
      return `/${artifact.name}`;
    case "dir":
      return `/${artifact.name}/`;
    case "suffix":
      return `*${artifact.suffix}`;
  }
}

/** Runtime-state directory: lock + budget live here, never committed. */
function locksDir(wikiDir: string): string {
  return join(wikiDir, LOCKS_DIR);
}

/**
 * Derived-cache directory: content-addressed artifacts rebuildable from source,
 * never committed. Its own `.gitignore` ignores it; so does the wiki dir's
 * hygiene block (`/.cache/`). Writers keyed by the wiki dir create it through
 * `ensureWikiCacheDir`.
 */
export function cacheDir(wikiDir: string): string {
  return join(wikiDir, CACHE_DIR);
}

/**
 * The cache directory's own ignore file (`*`). It keeps `.cache/` out of
 * `git status` even in a wiki dir whose `.gitignore` has no hygiene block yet
 * (`ensureWikiCacheDir`).
 */
export function cacheGitignorePath(wikiDir: string): string {
  return join(cacheDir(wikiDir), ".gitignore");
}

/**
 * The machine-local trust key for the committed routing map: which page metadata the current `index.json` bytes were last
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

/**
 * Scout context decisions: one advisory `<slice>.json` per Planning slice,
 * nested in a scout cache dir (the one {@link scoutCacheDir} names, or a
 * caller's own) so the scout cache's prune bounds them under its budget.
 */
export function scoutContextDecisionsDir(scoutCache: string): string {
  return join(scoutCache, "context-decisions");
}

/** Bounded history of per-Page and batch generation timing reports. */
export function generationTimingDir(wikiDir: string): string {
  return join(cacheDir(wikiDir), "generation-runs");
}

/** Bounded history of batch-refresh timing reports, kept like generation's. */
export function refreshTimingDir(wikiDir: string): string {
  return join(cacheDir(wikiDir), "refresh-runs");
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
  return userStateLockDir("wiki");
}

/** Stable identity used by the external wiki lock (path spelling normalized). */
function wikiLockIdentity(wikiDir: string): string {
  return resolve(wikiDir);
}

/**
 * The wiki write-lock directory. The leaf keeps the `expand` name
 * of the retired flow that introduced the lock: a process still running an
 * older CodeWiki contends on this exact path, so renaming it would let two
 * versions write one wiki at once.
 */
export function wikiWriteLockDir(wikiDir: string): string {
  const key = createHash("sha256").update(wikiLockIdentity(wikiDir)).digest("hex");
  return join(wikiLockRoot(), key, "expand");
}
