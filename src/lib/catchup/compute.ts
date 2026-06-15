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

import { exec as execCb } from "node:child_process";
import { promisify } from "node:util";
import { listSlugs, readPage, WIKI_DIR } from "@/lib/wiki/read";
import { splitPage } from "@/lib/drift/frontmatter";
import { checkPageDrift, type RefStatus } from "@/lib/drift/check";
import type { PageType } from "@/lib/wiki/schema";

const exec = promisify(execCb);

// A hung git must not pin the request; callers degrade to the no-baseline
// path on any failure, timeout included.
const EXEC_OPTS = { maxBuffer: 10 * 1024 * 1024, timeout: 30_000 };

/** Flows carry the mental model (CONTEXT.md), so they sort first. */
const TYPE_RANK: Record<PageType, number> = {
  flow: 0,
  overview: 1,
  module: 2,
  glossary: 3,
};

/** Broken is the loudest, then stale; fresh/unknown sink. */
const DRIFT_RANK: Record<RefStatus, number> = {
  broken: 0,
  stale: 1,
  unknown: 2,
  fresh: 3,
};

export type AffectedPage = {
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

async function headSha(cwd: string): Promise<string | null> {
  try {
    const { stdout } = await exec("git rev-parse --short HEAD", {
      ...EXEC_OPTS,
      cwd,
    });
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

/** Files changed between the baseline and the working tree (committed +
 * uncommitted, matching how drift defines "changed"). Null on no git baseline. */
async function changedFilesSince(
  sinceSha: string,
  cwd: string,
): Promise<Set<string> | null> {
  try {
    const { stdout } = await exec(`git diff --name-only ${sinceSha}`, {
      ...EXEC_OPTS,
      cwd,
    });
    // The wiki documents code, not itself — changes inside `.codewiki/` are
    // never code-delta or blind spots, so drop them from the set.
    const wikiPrefix = `${WIKI_DIR}/`;
    return new Set(
      stdout
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean)
        .map(posix)
        .filter((p) => !p.startsWith(wikiPrefix)),
    );
  } catch {
    return null;
  }
}

/** Commits on HEAD since the baseline (exclusive). 0 on any git failure. */
async function commitCountSince(sinceSha: string, cwd: string): Promise<number> {
  try {
    const { stdout } = await exec(`git rev-list --count ${sinceSha}..HEAD`, {
      ...EXEC_OPTS,
      cwd,
    });
    const n = parseInt(stdout.trim(), 10);
    return Number.isFinite(n) ? n : 0;
  } catch {
    return 0;
  }
}

type LoadedPage = {
  slug: string;
  title: string;
  type: PageType;
  refPaths: string[];
};

/** Read every page's references once. Unparseable pages are skipped, matching
 * the sidebar/drift sweeps — one bad page never fails the digest. */
async function loadPages(cwd: string): Promise<LoadedPage[]> {
  const out: LoadedPage[] = [];
  for (const slug of await listSlugs(cwd)) {
    try {
      const raw = await readPage(slug, cwd);
      const page = raw ? splitPage(raw.source) : null;
      if (!page) continue;
      out.push({
        slug,
        title: page.frontmatter.title,
        type: page.frontmatter.type,
        refPaths: page.frontmatter.references.map((r) => posix(r.path)),
      });
    } catch {
      // unreadable page — skip
    }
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
  sinceSha: string | null,
): Promise<CatchupReport> {
  const head = await headSha(cwd);
  if (!sinceSha) return emptyReport(null, head, true);

  const changed = await changedFilesSince(sinceSha, cwd);
  if (changed === null) {
    // Baseline sha doesn't exist in this repo (history rewritten, shallow
    // clone) — treat as no usable baseline rather than a silent empty delta.
    return emptyReport(sinceSha, head, true);
  }

  const pages = await loadPages(cwd);

  // Reverse index: changed file → pages citing it.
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
  for (const [slug, changedRefs] of citedChangedByPage) {
    const page = bySlug.get(slug)!;
    let driftState: RefStatus = "unknown";
    try {
      const raw = await readPage(slug, cwd);
      const parsed = raw ? splitPage(raw.source) : null;
      if (parsed) {
        driftState = (await checkPageDrift(parsed.frontmatter, cwd)).state;
      }
    } catch {
      // leave as unknown
    }
    affectedPages.push({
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
      DRIFT_RANK[a.driftState] - DRIFT_RANK[b.driftState] ||
      a.title.localeCompare(b.title),
  );

  // Blind spots — changed files no page covers.
  const blind = [...changed].filter((f) => !coveredFiles.has(f));
  const { groups, truncated } = groupBlindSpots(blind);

  return {
    sinceSha,
    headSha: head,
    noBaseline: false,
    commitCount: await commitCountSince(sinceSha, cwd),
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

export type AgentGrownPage = {
  slug: string;
  title: string;
  generatedAt: string | null;
};

/**
 * Pages an external agent grew via the expand endpoint (provenance
 * "agent-expand") since the user's baseline — the "grown by agents while you
 * were away" band (ADR-0014). Without a baseline timestamp every agent-grown
 * page counts as new. Newest first.
 */
export function agentGrownSince(
  pages: {
    slug: string;
    title: string;
    provenance?: string | null;
    generatedAt?: string | null;
  }[],
  lastReviewedAt: string | null,
): AgentGrownPage[] {
  return pages
    .filter((p) => p.provenance === "agent-expand")
    .filter((p) => !lastReviewedAt || (p.generatedAt != null && p.generatedAt > lastReviewedAt))
    .map((p) => ({ slug: p.slug, title: p.title, generatedAt: p.generatedAt ?? null }))
    .sort((a, b) => (b.generatedAt ?? "").localeCompare(a.generatedAt ?? ""));
}
