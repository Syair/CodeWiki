/**
 * The process-level, content-keyed cache in front of the whole-wiki Drift sweep
 * (COD-perf).
 *
 * The sweep is the most expensive read in the app — hundreds of file reads,
 * tree-sitter parses, and git subprocesses — and every consumer (the sidebar
 * roll-up on each layout mount, the graph drift overlay on each enable, the
 * drift dashboard, all concurrently on a hard /wiki/drift load) recomputed it
 * from scratch; the route's ETag only ever saved response bytes.
 *
 * Cache discipline, same as `loadImportGraph`: the key is content, never a
 * clock — `repositoryContentKey` (HEAD + dirty/untracked digests, so any source
 * change moves it) joined with a digest of every wiki page's bytes (so any page
 * change moves it even when the wiki dir is gitignored). Cited-file stat stamps,
 * captured before the sweep, close the one path the key cannot see (ignored
 * files). Three refusals keep the cache honest:
 *
 *   - No repository identity → no caching *and no sharing*: an in-flight sweep
 *     can't be proven to describe the content this caller would read.
 *   - Dedup is keyed by content *and* by the cited-file stamps, not by target
 *     (`loadImportGraph`'s pending-map discipline): a caller whose writes just
 *     moved either signal never attaches to a sweep of content it can prove is
 *     not its own. Sharing on the key alone would re-open the gap the stamps
 *     exist to close, since a running sweep's ignored-file reads are older than
 *     a joiner's request.
 *   - A non-deterministic sweep (a check threw, resolver infrastructure failed,
 *     or a baseline diff nulled) is served but never stored — the per-request
 *     sweep always self-healed on the next request, and caching must not undo
 *     that. Deterministic domain outcomes such as gone or ambiguous symbols
 *     remain cacheable Unknown/Broken rows.
 *
 * Callers treat the returned rows as immutable — the route serializes them and
 * the dashboard renders them; a mutating caller must use the uncached sweep.
 */

import { createHash } from "node:crypto";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import type { GitPort } from "@/lib/git";
import type { WikiTarget } from "@/lib/wiki/target";
import type { LoadedPage } from "@/lib/wiki/wiki-pages";

/**
 * Every distinct project path the loaded pages cite — derived from frontmatter,
 * not from a sweep result, so it can be computed (and stamped) *before* the
 * sweep reads anything. Pages whose frontmatter doesn't parse cite nothing,
 * deterministically.
 */
function citedPaths(pages: LoadedPage[]): Set<string> {
  const paths = new Set<string>();
  for (const page of pages) {
    for (const ref of page.frontmatter?.references ?? []) paths.add(ref.path);
  }
  return paths;
}

/**
 * `mtimeMs:size` stamps for the cited paths — the belt to the content key's
 * braces. `repositoryContentKey` sees tracked, dirty, and untracked files, but
 * `git ls-files` never reports *ignored* paths, so a Reference into
 * generated-but-ignored code could change without moving the key. Stat is the
 * cheapest signal that catches it; any stamp mismatch forces a full re-sweep,
 * so a false positive costs a recompute, never a stale verdict.
 *
 * Taken once per request, *before* the sweep reads anything, and then used for
 * all three decisions (serve the cache, share a running sweep, store a result):
 * a write racing the sweep is recorded as a difference rather than as
 * already-seen.
 */
async function stampPaths(
  cwd: string,
  paths: Iterable<string>,
): Promise<Map<string, string>> {
  const stamps = new Map<string, string>();
  await Promise.all(
    [...paths].map(async (path) => {
      try {
        const s = await stat(join(cwd, path));
        stamps.set(path, `${s.mtimeMs}:${s.size}`);
      } catch {
        stamps.set(path, "gone");
      }
    }),
  );
  return stamps;
}

/**
 * Pure comparison of two stamp snapshots. Sound as an equality test only
 * because callers compare snapshots whose content key already matched, and an
 * equal key implies an identical cited-path set (the page corpus is part of
 * the key).
 */
function stampsEqual(a: Map<string, string>, b: Map<string, string>): boolean {
  if (a.size !== b.size) return false;
  for (const [path, stamp] of a) if (b.get(path) !== stamp) return false;
  return true;
}

/** Order-independent digest of a stamp snapshot, for the in-flight identity. */
function stampsDigest(stamps: Map<string, string>): string {
  const hash = createHash("sha1");
  for (const path of [...stamps.keys()].sort()) {
    hash.update(path).update("\0").update(stamps.get(path)!).update("\0");
  }
  return hash.digest("hex");
}

type SweepCacheEntry = {
  key: string;
  stamps: Map<string, string>;
  result: unknown[];
};

/** One cached sweep per WikiTarget; the app serves one wiki at a time, so a
 *  single slot per target is the whole working set. */
const sweepCache = new Map<string, SweepCacheEntry>();
const sweepInFlight = new Map<string, Promise<unknown[]>>();

/** Test/diagnostic hook. */
export function _clearSweepCache(): void {
  sweepCache.clear();
  sweepInFlight.clear();
}

/** What one uncached sweep produced, and whether every input answered honestly. */
export type SweepOutcome<Row> = { rows: Row[]; deterministic: boolean };

/**
 * Run `sweep` behind the cache and the in-flight dedup described above.
 *
 * Generic over the row type so this module never has to import the sweep's
 * result shape — the cache is about *identity of the inputs*, and knows nothing
 * about what a row says.
 */
export async function servedFromSweepCache<Row>(
  target: WikiTarget,
  git: GitPort,
  /** The corpus, or the read of it — awaited alongside the repository key so a
   *  caller that has to read the wiki still overlaps it with the git pass. */
  corpusRead: LoadedPage[] | Promise<LoadedPage[]>,
  sweep: (pages: LoadedPage[]) => Promise<SweepOutcome<Row>>,
): Promise<Row[]> {
  const { cwd, wikiDir } = target;
  const { repositoryContentKey } = await import("@/lib/wiki/repository-content");
  const [repoKey, pages] = await Promise.all([
    repositoryContentKey(cwd, git),
    corpusRead,
  ]);
  if (repoKey === null) return (await sweep(pages)).rows;

  const corpus = createHash("sha1");
  for (const page of pages) {
    corpus.update(page.slug).update("\0").update(page.source).update("\0");
  }
  const key = `${repoKey}\0${corpus.digest("hex")}`;
  const targetKey = `${cwd}\0${wikiDir}`;
  // One stat pass, taken before any read, decides all three questions below.
  const stamps = await stampPaths(cwd, citedPaths(pages));

  const hit = sweepCache.get(targetKey);
  if (hit && hit.key === key && stampsEqual(hit.stamps, stamps)) {
    return hit.result as Row[];
  }

  // A cited *ignored* file that churns during a sweep costs dedup (each caller
  // observing different bytes runs its own sweep) rather than correctness.
  // Tracked-file churn already behaves this way via the content key.
  const id = `${targetKey}\0${key}\0${stampsDigest(stamps)}`;
  const inflight = sweepInFlight.get(id) as Promise<Row[]> | undefined;
  if (inflight) return inflight;

  const run = (async () => {
    const { rows, deterministic } = await sweep(pages);
    if (deterministic) sweepCache.set(targetKey, { key, stamps, result: rows });
    return rows;
  })();

  sweepInFlight.set(id, run);
  try {
    return await run;
  } finally {
    sweepInFlight.delete(id);
  }
}
