/**
 * "What did my edits affect?" — the drift-repair primitive (ADR-0028).
 *
 * Given a set of source paths (or, by default, the files dirty against HEAD),
 * find every wiki page whose References cite one of them and roll each up
 * through the standard drift pipeline. This is the read the repairing agent
 * composes with `get_page` → rewrite → `save_page`: it answers *which pages*
 * and *which references*, with the same fresh/stale/broken verdicts the
 * reader's banners use.
 *
 * Pages whose frontmatter can't be parsed have no references to match and are
 * skipped — the format-health sweep owns that failure mode, not drift repair.
 */

import { systemGit, type GitPort } from "@/lib/git";
import { splitPage } from "./frontmatter";
import { readPage } from "@/lib/wiki/read";
import {
  loadOrBuildRoutingMapReadOnly,
  routingMapPageById,
} from "@/lib/wiki/routing-map";
import {
  checkPageDrift,
  createSweepResolver,
  type FileCache,
  type RefStatus,
  type RefDrift,
} from "./check";
import type { SymbolResolver } from "./treesitter";
import { createRepositoryPathResolver } from "@/lib/repository-path";

export type AffectedPage = {
  /** Immutable page id — the handle a repair passes to save_page. */
  id: string | null;
  slug: string;
  title: string;
  /** Whole-page roll-up, same rule as the reader's banner. */
  state: RefStatus;
  /** Every reference of the page, each with its own verdict + reason. */
  refs: RefDrift[];
};

export type CheckDriftResult =
  | { ok: true; paths: string[]; pages: AffectedPage[] }
  | { ok: false; code: "no-git"; message: string };

/** Frontmatter paths are posix-style; keep caller paths comparable. */
function posix(path: string): string {
  return path.replace(/\\/g, "/");
}

export async function checkDriftForPaths(
  cwd: string,
  wikiDir: string,
  paths?: string[],
  opts?: { git?: GitPort; resolver?: SymbolResolver; files?: FileCache },
): Promise<CheckDriftResult> {
  const git = opts?.git ?? systemGit;

  let targets: string[];
  if (paths && paths.length > 0) {
    const resolvePath = await createRepositoryPathResolver(cwd, git);
    const resolved = await Promise.all(paths.map((path) => resolvePath(path)));
    targets = resolved
      .filter((result): result is { ok: true; path: string } => result.ok)
      .map((result) => result.path);
  } else {
    const dirty = await git.dirtyFiles(cwd);
    if (dirty === null) {
      return {
        ok: false,
        code: "no-git",
        message:
          `Cannot determine dirty files: ${cwd} is not a git repository (or git is unavailable). ` +
          `Pass explicit paths instead.`,
      };
    }
    targets = dirty.map(posix);
  }

  if (targets.length === 0) return { ok: true, paths: [], pages: [] };
  const targetSet = new Set(targets);

  // The reverse index narrows the read set to pages that actually cite one of
  // the requested paths.  The old sweep parsed every wiki page before
  // discarding unrelated ones, which made a one-file check scale with the
  // whole wiki.  This is read-only: a missing/stale index is rebuilt in memory.
  const map = await loadOrBuildRoutingMapReadOnly(wikiDir);
  const candidateIds = new Set(
    targets.flatMap((path) => map.byFile[posix(path)] ?? []),
  );
  if (candidateIds.size === 0) return { ok: true, paths: targets, pages: [] };
  const candidates = [...candidateIds]
    .map((id) => routingMapPageById(map, id))
    .filter((entry): entry is NonNullable<typeof entry> => entry !== null)
    .sort((a, b) => a.slug.localeCompare(b.slug));

  const pages: AffectedPage[] = [];
  const changedCache = new Map<string, Set<string> | null>();
  const files = opts?.files ?? new Map();
  const resolver = opts?.resolver ?? createSweepResolver();
  for (const entry of candidates) {
    const page = await readPage(entry.slug, wikiDir);
    const fm = page ? splitPage(page.source)?.frontmatter ?? null : null;
    if (!fm) continue;

    // The response contract is about the requested paths. Restrict the
    // canonical drift roll-up to those references too; an unrelated broken
    // citation must not make a targeted check report `broken`.
    const selectedReferences = fm.references.filter((ref) =>
      targetSet.has(posix(ref.path)),
    );
    if (selectedReferences.length === 0) continue;
    const selectedFrontmatter = { ...fm, references: selectedReferences };

    // `selectedFrontmatter` keeps the page's `type`/`role`, so the roll-up
    // applies the same Role-derived coarse policy the reader and the dashboard
    // do — the narrowing is to the requested References, not to the policy.
    const report = await checkPageDrift(selectedFrontmatter, cwd, changedCache, {
      git,
      files,
      resolver,
    });
    pages.push({
      id: fm.id ?? null,
      slug: entry.slug,
      title: fm.title,
      state: report.state,
      refs: report.refs,
    });
  }

  return { ok: true, paths: targets, pages };
}
