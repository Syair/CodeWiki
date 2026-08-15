/**
 * Monday catch-up delta engine (ADR-0012). Answers "what changed since I last
 * reviewed the wiki, and which pages does it touch?" against an explicit
 * baseline commit. Pure with respect to `sinceSha` so it is unit-testable
 * against fixture repos the same way drift/check.ts is — baseline *selection*
 * (the per-user marker vs. the modal generated_at_sha fallback) lives in the
 * route, never here.
 *
 * Three outputs, in priority order:
 *   - affectedPages: pages citing a file that changed, with current drift state
 *   - blindSpots:    changed files no page cites — coverage gaps drift can't see
 *   - headline:      commit/file counts + the baseline, for scale at a glance
 */

import { relative, resolve } from "node:path";
import { systemGit, type GitPort } from "@/lib/git";
import { loadWikiPages, type LoadedPage as WikiLoadedPage } from "@/lib/wiki/wiki-pages";
import {
  checkPageDrift,
  createSweepResolver,
  type FileCache,
  type RefStatus,
} from "@/lib/drift/check";
import type { SymbolResolver } from "@/lib/drift/treesitter";
import { REF_STATUS_SEVERITY } from "@/lib/drift/classify";
import type { Frontmatter, PageType } from "@/lib/wiki/schema";

/** Flows carry the mental model (CONTEXT.md), so they sort first. */
const TYPE_RANK: Record<PageType, number> = {
  flow: 0,
  overview: 1,
  module: 2,
  glossary: 3,
};

export type AffectedPage = {
  id: string | null;
  slug: string;
  title: string;
  type: PageType;
  driftState: RefStatus;
  /** Cited files that changed since the baseline (posix, sorted, deduped). */
  changedRefs: string[];
};

export type BlindSpot = {
  /** Top-level directory of the changed files, or "." for repo-root files. */
  dir: string;
  files: string[];
};

export type CatchupReport = {
  /** Null when there is no usable baseline (first run, or not a git repo). */
  sinceSha: string | null;
  headSha: string | null;
  /** True when we couldn't establish a baseline — the UI invites marking one. */
  noBaseline: boolean;
  commitCount: number;
  changedFileCount: number;
  affectedPages: AffectedPage[];
  blindSpots: BlindSpot[];
  /** Changed files dropped from blindSpots by the cap — never silent. */
  blindSpotsTruncated: number;
};

/** Frontmatter paths are posix-style; keep git output comparable. */
function posix(p: string): string {
  return p.replace(/\\/g, "/");
}

const MAX_BLIND_SPOT_FILES = 200;

function emptyReport(
  sinceSha: string | null,
  headSha: string | null,
  noBaseline: boolean,
): CatchupReport {
  return {
    sinceSha,
    headSha,
    noBaseline,
    commitCount: 0,
    changedFileCount: 0,
    affectedPages: [],
    blindSpots: [],
    blindSpotsTruncated: 0,
  };
}

/** The wiki documents code, not itself — changes inside `.codewiki/` are
 * never code-delta or blind spots, so drop them from the changed set. This is
 * catch-up's blind-spot policy, deliberately not the GitPort's. */
function dropWikiPaths(
  changed: Set<string>,
  cwd: string,
  wikiDir: string,
): Set<string> {
  // Git reports repository-relative POSIX paths, while ADR-0023 permits the
  // wiki output to live at an arbitrary in-repo path (or outside the repo).
  // Derive the prefix from the resolved target instead of assuming `.codewiki`.
  const rel = relative(resolve(cwd), resolve(wikiDir)).replace(/\\/g, "/");
  const wikiPrefix = rel && rel !== "." && !rel.startsWith("../") && rel !== ".."
    ? `${rel.replace(/^\.\//, "")}/`
    : null;
  const normalized = [...changed].map(posix);
  return new Set(
    normalized.filter((path) =>
      wikiPrefix ? path !== wikiPrefix.slice(0, -1) && !path.startsWith(wikiPrefix) : true,
    ),
  );
}

type LoadedPage = {
  id: string | null;
  slug: string;
  title: string;
  type: PageType;
  refPaths: string[];
  /** Kept so the affected-page drift check reuses this read instead of a re-read. */
  frontmatter: Frontmatter;
};

/** Read every page's references once. Unparseable pages are skipped, matching
 * the sidebar/drift sweeps — one bad page never fails the digest. */
async function loadPages(
  wikiDir: string,
  preloaded?: WikiLoadedPage[],
): Promise<LoadedPage[]> {
  const out: LoadedPage[] = [];
  for (const page of preloaded ?? (await loadWikiPages(wikiDir))) {
    const fm = page.frontmatter;
    if (!fm) continue;
    out.push({
      id: page.id,
      slug: page.slug,
      title: fm.title,
      type: fm.type,
      refPaths: fm.references.map((r) => posix(r.path)),
      frontmatter: fm,
    });
  }
  return out;
}

function topDir(path: string): string {
  const slash = path.indexOf("/");
  return slash === -1 ? "." : path.slice(0, slash);
}

function groupBlindSpots(files: string[]): {
  groups: BlindSpot[];
  truncated: number;
} {
  const sorted = [...files].sort();
  const truncated = Math.max(0, sorted.length - MAX_BLIND_SPOT_FILES);
  const capped = sorted.slice(0, MAX_BLIND_SPOT_FILES);
  const byDir = new Map<string, string[]>();
  for (const f of capped) {
    const dir = topDir(f);
    const list = byDir.get(dir);
    if (list) list.push(f);
    else byDir.set(dir, [f]);
  }
  const groups = [...byDir.entries()]
    .map(([dir, fs]) => ({ dir, files: fs }))
    .sort((a, b) => a.dir.localeCompare(b.dir));
  return { groups, truncated };
}

/**
 * Compute the catch-up report for a baseline commit. `sinceSha === null`
 * (no marker, no git) yields the no-baseline report; the engine never throws
 * on git trouble — it degrades to empty.
 */
export async function computeCatchup(
  cwd: string,
  wikiDir: string,
  sinceSha: string | null,
  deps?: {
    git?: GitPort;
    pages?: WikiLoadedPage[];
    resolver?: SymbolResolver;
    files?: FileCache;
  },
): Promise<CatchupReport> {
  const git = deps?.git ?? systemGit;
  const head = await git.headSha(cwd);
  if (!sinceSha) return emptyReport(null, head, true);

  const changedRaw = await git.changedFilesSince(cwd, sinceSha);
  if (changedRaw === null) {
    // Baseline sha doesn't exist in this repo (history rewritten, shallow
    // clone) — treat as no usable baseline rather than a silent empty delta.
    return emptyReport(sinceSha, head, true);
  }
  // Keep the unfiltered Git result in the drift cache. Catch-up excludes its
  // configured wiki-output artifacts for coverage, but drift's baseline semantics
  // still need the raw changed set when checking a page's references.
  const normalizedChangedRaw = new Set([...changedRaw].map(posix));
  const changedCache = new Map<string, Set<string> | null>([[sinceSha, normalizedChangedRaw]]);
  const changed = dropWikiPaths(normalizedChangedRaw, cwd, wikiDir);

  const pages = await loadPages(wikiDir, deps?.pages);

  // Coverage of the *changed* set, derived here rather than from the routing
  // map's materialized reverse index (`byFile`) on purpose: the affected-page
  // pass needs each page's frontmatter for its drift check (below), which the
  // map doesn't carry, and this engine stays map-free so it unit-tests against
  // fixture wikis (like drift/check.ts) without building an index.json first.
  const citedChangedByPage = new Map<string, Set<string>>(); // slug → changed paths
  const coveredFiles = new Set<string>();
  for (const page of pages) {
    for (const ref of page.refPaths) {
      if (changed.has(ref)) {
        coveredFiles.add(ref);
        const set = citedChangedByPage.get(page.slug) ?? new Set<string>();
        set.add(ref);
        citedChangedByPage.set(page.slug, set);
      }
    }
  }

  // Affected pages — only those that actually cite a changed file. Drift state
  // is computed once per affected page (not the whole wiki) to keep the cost
  // proportional to the delta, not the wiki size.
  const bySlug = new Map(pages.map((p) => [p.slug, p]));
  const affectedPages: AffectedPage[] = [];
  const files: FileCache = deps?.files ?? new Map();
  const resolver = deps?.resolver ?? createSweepResolver();
  for (const [slug, changedRefs] of citedChangedByPage) {
    const page = bySlug.get(slug)!;
    let driftState: RefStatus = "unknown";
    try {
      driftState = (
        await checkPageDrift(page.frontmatter, cwd, changedCache, {
          git,
          files,
          resolver,
        })
      ).state;
    } catch {
      // leave as unknown
    }
    affectedPages.push({
      id: page.id,
      slug,
      title: page.title,
      type: page.type,
      driftState,
      changedRefs: [...changedRefs].sort(),
    });
  }
  affectedPages.sort(
    (a, b) =>
      TYPE_RANK[a.type] - TYPE_RANK[b.type] ||
      // Loudest drift first — the canonical severity order, descending.
      REF_STATUS_SEVERITY[b.driftState] - REF_STATUS_SEVERITY[a.driftState] ||
      a.title.localeCompare(b.title),
  );

  // Blind spots — changed files no page covers.
  const blind = [...changed].filter((f) => !coveredFiles.has(f));
  const { groups, truncated } = groupBlindSpots(blind);

  return {
    sinceSha,
    headSha: head,
    noBaseline: false,
    commitCount: (await git.commitCountSince(cwd, sinceSha)) ?? 0,
    changedFileCount: changed.size,
    affectedPages,
    blindSpots: groups,
    blindSpotsTruncated: truncated,
  };
}

/**
 * Pick an implicit baseline when the user has no `lastReviewedSha` yet: the
 * `generated_at_sha` shared by the most pages — "what changed since this wiki
 * was built." Returns null when no page carries a usable sha.
 */
export function modalGeneratedSha(
  shas: (string | null | undefined)[],
): string | null {
  const counts = new Map<string, number>();
  for (const sha of shas) {
    if (!sha || sha === "unknown") continue;
    counts.set(sha, (counts.get(sha) ?? 0) + 1);
  }
  let best: string | null = null;
  let bestCount = 0;
  for (const [sha, count] of counts) {
    if (count > bestCount) {
      best = sha;
      bestCount = count;
    }
  }
  return best;
}
