/**
 * The Drift sweep, behind a Page selection (COD-170).
 *
 * There is one expensive thing here — read the cited files once, parse each one
 * once, diff each distinct baseline once, roll every Page up with bounded
 * concurrency — and it used to be reachable four ways. `checkAllPagesDetailed`
 * swept everything and let the caller filter; `checkDriftForPaths` re-derived
 * the narrowing, the changed-file map, the FileCache and the resolver by hand;
 * the Live endpoint and the reader each threaded their own kit through.
 *
 * The public input is now *which Pages*, not *which caches*. Everything the
 * sweep needs to be fast is private to it, so a new caller cannot get the
 * lifetime of a cache wrong: a FileCache that outlives its working-tree
 * snapshot answers from bytes that no longer exist on disk, and a resolver
 * keyed on cited path does the same for parses.
 *
 * The same goes for **Evidence placement** (ADR-0059): a sweep opens exactly
 * one, and hands it back on its result, so a caller that also reads Lag, the
 * basis label or HEAD reads them from the same facts the rows and the cache
 * key were computed on, however the refs move mid-request.
 */

import { systemGit, type GitPort } from "@/lib/git";
import { createRepositoryPathResolver } from "@/lib/repository-path";
import { toPosixPath } from "@/lib/util/path";
import { openEvidencePlacement, type EvidencePlacement } from "@/lib/wiki/evidence-placement";
import { readPage } from "@/lib/wiki/read";
import {
  loadOrBuildRoutingMapReadOnly,
  routingMapPageById,
} from "@/lib/wiki/routing-map";
import { splitPage } from "./frontmatter";
import {
  checkAllPagesDetailed,
  checkAllPagesDetailedCached,
  type PageDriftDetail,
} from "./check";
import type { SymbolResolver } from "./symbol-index";
import type { WikiTarget } from "@/lib/wiki/target";
import type { LoadedPage } from "@/lib/wiki/wiki-pages";

/**
 * Which Pages a sweep covers. Closed on purpose: a fifth way to pick Pages is
 * a variant here, reviewed against the narrowing rules below, not a new caller
 * assembling the pipeline for itself.
 */
export type DriftSelection =
  /** Every Page in the wiki — the dashboard and the sidebar roll-up. */
  | { kind: "all" }
  /** Named Pages, whatever they cite. */
  | { kind: "slugs"; slugs: readonly string[] }
  /** Pages citing these source paths, rolled up over *those* References only. */
  | { kind: "citing"; paths: readonly string[] }
  /** Pages citing anything dirty against HEAD (ADR-0028's default). */
  | { kind: "dirty" };

export type DriftSweepResult =
  | {
      ok: true;
      /** The source paths the selection resolved to; empty for Page-shaped modes. */
      paths: string[];
      pages: PageDriftDetail[];
      /**
       * The one placement this sweep opened and placed against. A live object,
       * never data: every caller picks the fields it serializes.
       */
      placement: EvidencePlacement;
    }
  | { ok: false; code: "no-git"; message: string };

export type DriftSweepInput = {
  /** Which codebase, which wiki dir — resolved once at the request boundary. */
  target: WikiTarget;
  selection: DriftSelection;
  git?: GitPort;
  /**
   * A corpus the caller already read (COD-47's shared-read pattern). When
   * given, the selection narrows it instead of reading the wiki again.
   */
  pages?: LoadedPage[];
  /**
   * Serve the process-level content-keyed sweep cache. Only meaningful for
   * `all`, whose result is the thing every reader wants and nobody mutates; a
   * narrowed sweep's rows carry narrowed References and must never be stored
   * under the whole-wiki key.
   */
  cached?: boolean;
  /**
   * Operation-count test seam. Production lets the sweep build (and scope) its
   * own resolver — the point of this module is that no caller has to know a
   * resolver exists, let alone how long one may live.
   */
  _resolver?: SymbolResolver;
  /**
   * A placement already opened on `target`, used instead of opening one: the
   * test seam for a fixed or pre-moved clone. Production omits it.
   */
  placement?: EvidencePlacement;
};

export async function sweepDrift(input: DriftSweepInput): Promise<DriftSweepResult> {
  const git = input.git ?? systemGit;
  // Opened once, up front, so it overlaps the corpus and path reads below. A
  // no-git refusal never awaits it; only a GitPort that throws, which no
  // adapter does, could reject it, and that rejection must not go unhandled.
  const opened = input.placement
    ? Promise.resolve(input.placement)
    : openEvidencePlacement(input.target, { git });
  opened.catch(() => undefined);

  if (input.selection.kind === "all") {
    const sweep = input.cached ? checkAllPagesDetailedCached : checkAllPagesDetailed;
    const placement = await opened;
    return {
      ok: true,
      paths: [],
      pages: await sweep(input.target, placement, {
        git,
        ...(input.pages ? { pages: input.pages } : {}),
        ...(input._resolver ? { resolver: input._resolver } : {}),
      }),
      placement,
    };
  }

  if (input.selection.kind === "slugs") {
    // Deduped: two requests naming the same slug are one Page, not one Page
    // swept twice and reported twice.
    const wanted = [...new Set(input.selection.slugs)];
    const pages = await readSelected(input, wanted);
    const placement = await opened;
    return { ok: true, paths: [], pages: await runSweep(input, git, placement, pages), placement };
  }

  const targets = await resolveTargets(input, git);
  if (!targets.ok) return targets;
  if (targets.paths.length === 0) {
    return { ok: true, paths: [], pages: [], placement: await opened };
  }

  const targetSet = new Set(targets.paths);
  const candidates = await citingSlugs(input, targetSet);
  // The response contract is about the requested paths, so the roll-up sees
  // only those References: an unrelated broken Reference elsewhere on the Page
  // must not make a targeted check report `broken`. The Page keeps its
  // `type`/`role`, so the Role-derived coarse policy (COD-167) still applies —
  // the narrowing is to References, not to the policy.
  const narrowed = (await readSelected(input, candidates))
    .map((page) => narrowToPaths(page, targetSet))
    .filter((page): page is LoadedPage => page !== null);

  const placement = await opened;
  return {
    ok: true,
    paths: targets.paths,
    pages: await runSweep(input, git, placement, narrowed),
    placement,
  };
}

/**
 * Restrict a Page to the References that name one of `paths`, or drop it.
 * Only the list narrows: the anchors and each kept Reference's `located_at`
 * stay, so the narrowed Page is placed exactly as the whole one would be.
 */
function narrowToPaths(page: LoadedPage, paths: Set<string>): LoadedPage | null {
  const frontmatter = page.frontmatter;
  if (!frontmatter) return null;
  const references = frontmatter.references.filter((ref) => paths.has(toPosixPath(ref.path)));
  if (references.length === 0) return null;
  return { ...page, frontmatter: { ...frontmatter, references } };
}

/** The source paths a path-shaped selection covers. */
async function resolveTargets(
  input: DriftSweepInput,
  git: GitPort,
): Promise<{ ok: true; paths: string[] } | Extract<DriftSweepResult, { ok: false }>> {
  if (input.selection.kind === "dirty") {
    const dirty = await git.dirtyFiles(input.target.cwd);
    if (!dirty.ok) {
      const why =
        dirty.cause === "git-timed-out"
          ? "git did not answer in time"
          : `${input.target.cwd} is not a git repository (or git is unavailable)`;
      return {
        ok: false,
        code: "no-git",
        message: `Cannot determine dirty files: ${why}. Pass explicit paths instead.`,
      };
    }
    return { ok: true, paths: [...new Set(dirty.value)] };
  }
  if (input.selection.kind !== "citing" || input.selection.paths.length === 0) {
    return { ok: true, paths: [] };
  }
  // Caller paths may be absolute, or relative to somewhere other than the
  // repository root; an unresolvable one selects nothing rather than failing.
  const resolvePath = await createRepositoryPathResolver(input.target.cwd, git);
  const resolved = await Promise.all(
    input.selection.paths.map((path) => resolvePath(path)),
  );
  return {
    ok: true,
    paths: [
      ...new Set(
        resolved
          .filter((result): result is { ok: true; path: string } => result.ok)
          .map((result) => toPosixPath(result.path)),
      ),
    ],
  };
}

/**
 * The Pages that cite one of `paths`, by slug.
 *
 * Through the Routing map's reverse index, so a one-file check costs one map
 * read and a handful of Page reads instead of parsing the whole wiki to throw
 * most of it away. The map is a derivable cache (ADR-0013) and this read never
 * persists it, so a missing or stale one is rebuilt in memory.
 */
async function citingSlugs(input: DriftSweepInput, paths: Set<string>): Promise<string[]> {
  if (input.pages) {
    return input.pages
      .filter((page) =>
        page.frontmatter?.references.some((ref) => paths.has(toPosixPath(ref.path))),
      )
      .map((page) => page.slug);
  }
  const map = await loadOrBuildRoutingMapReadOnly(input.target.wikiDir);
  const ids = new Set([...paths].flatMap((path) => map.byFile[path] ?? []));
  return [...ids]
    .map((id) => routingMapPageById(map, id))
    .filter((entry): entry is NonNullable<typeof entry> => entry !== null)
    .map((entry) => entry.slug);
}

/** Read exactly the selected Pages, in stable slug order. */
async function readSelected(
  input: DriftSweepInput,
  slugs: readonly string[],
): Promise<LoadedPage[]> {
  const ordered = [...slugs].sort((a, b) => a.localeCompare(b));
  if (input.pages) {
    const bySlug = new Map(input.pages.map((page) => [page.slug, page]));
    return ordered
      .map((slug) => bySlug.get(slug))
      .filter((page): page is LoadedPage => page?.frontmatter != null);
  }
  const loaded = await Promise.all(
    ordered.map(async (slug) => {
      const raw = await readPage(slug, input.target.wikiDir);
      if (!raw) return null;
      const split = splitPage(raw.source);
      // A Page whose fence doesn't parse cites nothing; the format-health sweep
      // owns that failure mode, not drift.
      if (!split) return null;
      const page: LoadedPage = {
        slug,
        source: raw.source,
        frontmatter: split.frontmatter,
        body: split.body,
        id: split.frontmatter.id ?? null,
      };
      return page;
    }),
  );
  return loaded.filter((page): page is LoadedPage => page !== null);
}

/**
 * Run the shared sweep over an already-selected corpus. Going through
 * `checkAllPagesDetailed` with an explicit `pages` is what keeps every mode on
 * one implementation of the caches, the resolver, and the concurrency.
 */
function runSweep(
  input: DriftSweepInput,
  git: GitPort,
  placement: EvidencePlacement,
  pages: LoadedPage[],
): Promise<PageDriftDetail[]> {
  if (pages.length === 0) return Promise.resolve([]);
  return checkAllPagesDetailed(input.target, placement, {
    git,
    pages,
    ...(input._resolver ? { resolver: input._resolver } : {}),
  });
}
