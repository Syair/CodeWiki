/**
 * View-time half of drift detection (ADR-0002). Classifies every Reference of
 * a page against the current working tree and rolls the page up to one of:
 *
 *   fresh   — every Reference resolves and matches its captured hash
 *   stale   — everything still resolves, but cited content changed
 *   broken  — at least one Reference no longer resolves at all
 *   unknown — we genuinely can't tell (no captured hash and no Git evidence
 *              for that path)
 *
 * Two neighbours carry the parts that are not per-Reference probing: the git
 * baseline a hashless Reference is judged against lives in `baseline.ts`, and
 * the process-level cache in front of the whole-wiki sweep in `sweep-cache.ts`.
 */

import { systemGit, type GitPort } from "@/lib/git";
import { mapBounded } from "@/lib/util/async";
import { toPosixPath } from "@/lib/util/path";
import { roleOf, type Frontmatter, type Reference, type Role } from "@/lib/wiki/schema";
import type { WikiTarget } from "@/lib/wiki/target";
import type { LoadedPage } from "@/lib/wiki/wiki-pages";
import {
  baselineChangedSet,
  driftBaselineSha,
  gitFileListings,
  KNOWN_KEY,
  UNTRACKED_KEY,
  type ChangedCache,
} from "./baseline";
import { servedFromSweepCache } from "./sweep-cache";
import { langForPath } from "./treesitter";
import {
  indexSymbols,
  OversizedSourceError,
  selectDeclaration,
  type SymbolResolver,
} from "./symbol-index";
import type { ResolvedSymbol } from "./symbol";
import {
  classifyReference,
  rollUpPageState,
  type Detail,
  type RefDrift,
  type RefStatus,
  type SymbolResolution,
} from "./classify";
import {
  readProjectFile,
  readProjectFileCached,
  sliceLines,
  type ProjectFile,
} from "./read-source";

// The drift rule and its roll-up live in classify.ts now (COD-45). The roll-up
// itself is deliberately *not* re-exported: since COD-167 the Page-level state
// has exactly one entry point, `checkPageDrift`, which derives the coarse policy
// from the Page's Role. A surface that rolled its own refs up separately could
// disagree with it again.
export type { RefDrift, RefStatus };

export type DriftReport = {
  state: RefStatus;
  refs: RefDrift[];
};

/**
 * Return the file-level evidence available to the classifier. A clean diff is
 * conclusive only when Git's tracked + visible-untracked listing includes the
 * path; otherwise the hashless result must stay unknown.
 */
function fileChangedStatus(
  changed: Set<string> | null,
  known: Set<string> | null | undefined,
  path: string,
): boolean | null {
  if (changed === null) return null;
  if (changed.has(path)) return true;
  if (known === null || known === undefined) return null;
  return known.has(path) ? false : null;
}

/**
 * Probe a symbol Reference's current structural state. The orchestrator's one
 * optimization lives here: resolution is skipped for a Reference git says sits
 * in an untouched file *and* that has no captured hash — nothing but git could
 * have decided it anyway. A Reference that carries a hash is always resolved,
 * because the hash outranks git (see {@link classifyReference}).
 */
async function probeSymbol(
  ref: Extract<Reference, { kind: "symbol" }>,
  text: string,
  fileChanged: boolean | null,
  resolver: SymbolResolver,
): Promise<Detail> {
  const lang = langForPath(ref.path);
  if (!lang) return { kind: "symbol", langSupported: false };
  if (fileChanged === false && !ref.body_hash) {
    return { kind: "symbol", langSupported: true, resolution: { status: "skipped" } };
  }
  let resolution: SymbolResolution;
  try {
    const resolved = await resolver(text, lang, ref.symbol, ref.path);
    if (!resolved) resolution = { status: "gone" };
    else if (resolved.ambiguous) {
      resolution = {
        status: "ambiguous",
        containers: resolved.ambiguousContainers,
      };
    }
    else resolution = { status: "resolved", resolved };
  } catch (err) {
    // A thrown resolver is an infrastructure failure, not a deterministic
    // domain result. Classification remains Unknown, while sweep callers use
    // the metadata to avoid caching this request's verdicts.
    resolution = {
      status: "failed",
      infrastructure: true,
      reason: err instanceof OversizedSourceError ? err.message : undefined,
    };
  }
  return { kind: "symbol", langSupported: true, resolution };
}

/**
 * Sweep-scoped memo of `readProjectFile`, keyed by project-relative path.
 * References cite files far more often than there are files (COD-perf: 1243
 * References over 252 distinct paths here), and without this each Reference
 * re-read its file from disk. Scoped to one sweep so it never outlives the
 * working-tree snapshot the sweep read.
 */
export type FileCache = Map<string, Promise<ProjectFile>>;

/** Bound per-Reference file/symbol work without changing result order. */
const REFERENCE_CONCURRENCY = 16;

type CheckedReference = {
  drift: RefDrift;
  infrastructureFailure: boolean;
};

type CheckedReferences = {
  refs: RefDrift[];
  infrastructureFailure: boolean;
};

function isResolverInfrastructureFailure(detail: Detail): boolean {
  return (
    detail.kind === "symbol" &&
    detail.langSupported &&
    detail.resolution.status === "failed" &&
    detail.resolution.infrastructure === true
  );
}

async function checkReferenceWithMetadata(
  ref: Reference,
  changed: Set<string> | null,
  cwd: string,
  resolver: SymbolResolver,
  files?: FileCache,
  known?: Set<string> | null,
): Promise<CheckedReference> {
  const file = await readCached(cwd, ref.path, files);
  if (file.kind === "unsafe-path") {
    return {
      drift: classifyReference(ref, { file: "unsafe-path" }),
      infrastructureFailure: false,
    };
  }
  if (file.kind === "missing") {
    return {
      drift: classifyReference(ref, { file: "missing" }),
      infrastructureFailure: false,
    };
  }
  if (file.kind === "oversized") {
    return {
      drift: classifyReference(ref, {
        file: "oversized",
        bytes: file.bytes,
        limit: file.limit,
      }),
      infrastructureFailure: false,
    };
  }

  const normalizedPath = toPosixPath(ref.path);
  const fileChanged = fileChangedStatus(changed, known, normalizedPath);

  let detail: Detail;
  if (ref.kind === "file") {
    detail = { kind: "file", text: file.text };
  } else if (ref.kind === "lines") {
    detail = { kind: "lines", slice: sliceLines(file.text, ref.lines) };
  } else {
    detail = await probeSymbol(ref, file.text, fileChanged, resolver);
  }

  return {
    drift: classifyReference(ref, { file: "ok", fileChanged, detail }),
    infrastructureFailure: isResolverInfrastructureFailure(detail),
  };
}

async function checkReferencesBounded(
  references: Reference[],
  changed: Set<string> | null,
  known: Set<string> | null,
  cwd: string,
  resolver: SymbolResolver,
  files: FileCache,
): Promise<CheckedReferences> {
  const checked = await mapBounded(references, REFERENCE_CONCURRENCY, (ref) =>
    checkReferenceWithMetadata(ref, changed, cwd, resolver, files, known),
  );
  return {
    refs: checked.map((entry) => entry.drift),
    infrastructureFailure: checked.some((entry) => entry.infrastructureFailure),
  };
}

function readCached(
  cwd: string,
  path: string,
  files: FileCache | undefined,
): Promise<ProjectFile> {
  if (!files) return readProjectFile(cwd, path);
  return readProjectFileCached(cwd, path, files);
}

/**
 * Resolve a Reference to a {@link Probe} — all the file I/O, line slicing, and
 * symbol resolution — then hand it to the pure {@link classifyReference} rule.
 * The orchestrator does effects; the rule decides the status.
 *
 * Exported for capability search (ADR-0025), which drift-checks one symbol
 * Reference per hit with no git baseline (`changed: null`) — the captured
 * hashes are the source of truth there, exactly as they are here.
 */
export async function checkReference(
  ref: Reference,
  changed: Set<string> | null,
  cwd: string,
  resolver: SymbolResolver,
  files?: FileCache,
  /** Tracked + visible-untracked paths; null/omitted means membership unknown. */
  known?: Set<string> | null,
): Promise<RefDrift> {
  return (
    await checkReferenceWithMetadata(ref, changed, cwd, resolver, files, known)
  ).drift;
}

type CheckedPageDrift = {
  report: DriftReport;
  infrastructureFailure: boolean;
};

async function checkPageDriftWithMetadata(
  frontmatter: PageDriftInput,
  cwd: string,
  /** Optional pre-computed changed-file set, keyed per {@link driftBaselineSha}
   *  — lets a sweep run one git diff per distinct sha, not per page. */
  changedCache?: ChangedCache,
  /** Inject a fake SymbolResolver in tests (COD-45), and a fake GitPort for the
   *  baseline. `files` shares one {@link FileCache} across a whole sweep. */
  opts?: {
    resolver?: SymbolResolver;
    git?: GitPort;
    files?: FileCache;
  },
): Promise<CheckedPageDrift> {
  // Callers that pass no caches still get the sweep's per-call economics
  // (COD-perf): one read and one parse per distinct cited file instead of one
  // per Reference. Both caches are scoped to this call — a single working-tree
  // snapshot — which is exactly what makes the path a sound key; resolution
  // itself is a pure function of (source, lang, symbol), so verdicts are
  // byte-identical to the uncached loop.
  const resolver = opts?.resolver ?? createSweepResolver();
  const files = opts?.files ?? new Map();
  const git = opts?.git ?? systemGit;
  const needsGit = frontmatter.references.some((ref) => !ref.body_hash);
  const baseline = needsGit
    ? await baselineChangedSet(
        git,
        cwd,
        driftBaselineSha(frontmatter),
        true,
        changedCache,
      )
    : { changed: null, known: null };

  // References are independent; overlap their file I/O with a fixed ceiling.
  // The shared Promise cache still makes concurrent References to one path read
  // and parse it once, and indexed assignment preserves frontmatter order.
  const checked = await checkReferencesBounded(
    frontmatter.references,
    baseline.changed,
    baseline.known,
    cwd,
    resolver,
    files,
  );

  const state = rollUpPageState(checked.refs, roleOf(frontmatter));

  return {
    report: { state, refs: checked.refs },
    infrastructureFailure: checked.infrastructureFailure,
  };
}

/**
 * What drifting one Page needs to know about it: the References to check, the
 * baseline to check them against, and — since COD-167 — the `type`/`role` pair
 * the coarse policy is derived from. Role is part of the *input*, not an
 * option, which is what makes a caller unable to omit the policy.
 */
export type PageDriftInput = Pick<
  Frontmatter,
  | "references"
  | "generated_at_sha"
  | "verified_at_sha"
  | "verified_source_clean"
  | "type"
> &
  Pick<Partial<Frontmatter>, "role">;

export async function checkPageDrift(
  frontmatter: PageDriftInput,
  cwd: string,
  changedCache?: ChangedCache,
  opts?: {
    resolver?: SymbolResolver;
    git?: GitPort;
    files?: FileCache;
  },
): Promise<DriftReport> {
  return (await checkPageDriftWithMetadata(frontmatter, cwd, changedCache, opts)).report;
}

export type PageDriftSummary = {
  slug: string;
  state: RefStatus;
};

export type PageDriftDetail = {
  id: string | null;
  slug: string;
  /** Falls back to the slug when frontmatter can't be parsed. */
  title: string;
  type: string | null;
  /**
   * The Page's Role, resolved through `roleOf` as the roll-up resolved it
   * (ADR-0048); null when the frontmatter could not be read. The wiki
   * freshness summary measures Area Pages apart by it.
   */
  role: Role | null;
  generated_at_sha: string | null;
  /** The Revalidation stamp. With `generated_at_sha` it names the Freshness
   *  anchor Lag counts from (`freshnessAnchor`). */
  verified_at_sha: string | null;
  state: RefStatus;
  refs: RefDrift[];
  /**
   * Set only on a row the sweep could not check at all: its frontmatter did
   * not parse, or the check threw. `refs` is then empty for want of evidence,
   * not because the Page cites nothing, so a consumer that counts citations
   * (the wiki freshness summary) must not read this row as citing nothing.
   */
  unreadable?: true;
};

/**
 * A {@link SymbolResolver} that parses each distinct cited file once and
 * answers every symbol query for it from the cached index. Scoped to one sweep
 * so it never outlives the working-tree snapshot the sweep read — which is also
 * what makes the cited path a sound cache key. This is the sweep's core
 * optimization: the dashboard cites 479 symbols across only ~140 distinct
 * files, so a naive per-Reference resolver parses each file ~3.4x.
 *
 * Exported so every multi-Reference drift caller (refresh, repair, capability
 * search) can share one resolver across a batch instead of re-deriving the
 * pattern.
 */
export function createSweepResolver(
  indexer: typeof indexSymbols = indexSymbols,
): SymbolResolver {
  const indexed = new Map<string, Promise<Map<string, ResolvedSymbol[]>>>();
  return (source, lang, symbol, path) => {
    // Within one sweep a cited path is read once and its source is fixed, so
    // the path identifies exactly the index the source text would — without
    // retaining (and re-hashing) a full copy of every indexed file as the key.
    const key = path ? `${lang} ${path}` : `${lang} ${source}`;
    let idx = indexed.get(key);
    if (!idx) {
      idx = indexer(source, lang);
      indexed.set(key, idx);
    }
    return idx.then((index) => selectDeclaration(index, symbol));
  };
}

/** Drift one page to a dashboard row, degrading a parse failure to "unknown". */
async function checkOnePageDetailed(
  page: { id: string | null; slug: string; frontmatter: Frontmatter | null },
  cwd: string,
  changedCache: ChangedCache,
  resolver: SymbolResolver,
  files: FileCache,
  git?: GitPort,
  /** Reports transient trouble (a locked file, an EMFILE, or resolver
   * infrastructure failure), not deterministic domain Unknown results. */
  onNondeterministic?: () => void,
): Promise<PageDriftDetail> {
  const unknownRow: PageDriftDetail = {
    id: page.id,
    slug: page.slug,
    title: page.slug,
    type: null,
    role: null,
    generated_at_sha: null,
    verified_at_sha: null,
    state: "unknown",
    refs: [],
    unreadable: true,
  };
  const fm = page.frontmatter;
  if (!fm) return unknownRow;
  try {
    const checked = await checkPageDriftWithMetadata(fm, cwd, changedCache, {
      resolver,
      files,
      git,
    });
    if (checked.infrastructureFailure) onNondeterministic?.();
    const report = checked.report;
    return {
      id: fm.id ?? null,
      slug: page.slug,
      title: fm.title,
      type: fm.type,
      role: roleOf(fm),
      generated_at_sha: fm.generated_at_sha,
      verified_at_sha: fm.verified_at_sha ?? null,
      state: report.state,
      refs: report.refs,
    };
  } catch {
    onNondeterministic?.();
    return unknownRow;
  }
}

/** How many pages drift concurrently — overlaps the per-ref file I/O without
 *  flooding the tree-sitter parser or the OS with unbounded file handles. */
const SWEEP_CONCURRENCY = 8;

/** What the whole-wiki sweep accepts beside its {@link WikiTarget}. */
export type SweepOptions = {
  git?: GitPort;
  /** A corpus the caller already read (COD-47's shared-read pattern) — the
   *  drift dashboard shares one read across this sweep, the format sweep, and
   *  the page graph. */
  pages?: LoadedPage[];
  resolver?: SymbolResolver;
};

/**
 * Full per-Reference detail for every page — the drift dashboard's data
 * source. Same degradation rules as the rollup: a page that can't be parsed
 * reports "unknown" with no refs instead of failing the sweep.
 *
 * Four sweep-wide optimizations over a naive per-page/per-ref loop (COD-perf):
 *   1. Every needed baseline sha's `git diff` runs once, up front, in
 *      parallel — the page loop then only reads a fully-populated cache. The
 *      fully hashed pages are excluded because their captured hashes are
 *      authoritative and classification never consults git.
 *      key is {@link driftBaselineSha}, the same one the check looks up: keyed
 *      on `generated_at_sha` alone, every Revalidated page missed the cache and
 *      spawned its own `git diff` from inside the worker pool.
 *   2. One read per distinct cited file, shared across every Reference to it.
 *   3. One tree-sitter parse per distinct source file, shared across every
 *      Reference via {@link createSweepResolver} (~3.4x fewer parses here).
 *   4. Pages drift with bounded concurrency, overlapping their file I/O.
 * Output order matches `loadWikiPages` regardless of completion order.
 */
export async function checkAllPagesDetailed(
  target: WikiTarget,
  opts?: SweepOptions,
): Promise<PageDriftDetail[]> {
  const git = opts?.git ?? systemGit;
  const pages = opts?.pages ?? (await loadCorpus(target.wikiDir));
  return (await sweepAllPages(target.cwd, git, pages, opts?.resolver)).rows;
}

/** Read the wiki corpus lazily, so `drift/` keeps no eager edge into the page
 *  reader (the barrel is imported by the Live endpoint's bundle). */
async function loadCorpus(wikiDir: string): Promise<LoadedPage[]> {
  const { loadWikiPages } = await import("@/lib/wiki/wiki-pages");
  return loadWikiPages(wikiDir);
}

/**
 * The sweep proper, reporting whether every input answered honestly.
 * `deterministic` is false when any page's check *threw* (a locked file, a
 * transient fs error — the row degraded to "unknown" for reasons that are not
 * a function of the content), any baseline `git diff` returned null (a git
 * timeout degrades every hashless Reference on that baseline), or the
 * untracked listing failed (which silently answers "unchanged" for a hashless
 * Reference into an uncommitted file). A dangling baseline sha also reads as
 * null and forfeits caching — over-conservative, but indistinguishable from a
 * transient failure from here, and the cost is a recompute, never a wrong
 * answer.
 */
async function sweepAllPages(
  cwd: string,
  git: GitPort,
  pages: LoadedPage[],
  resolver?: SymbolResolver,
): Promise<{ rows: PageDriftDetail[]; deterministic: boolean }> {
  let deterministic = true;

  // (1) One git diff per distinct baseline sha, all at once, before the page
  // loop — dedupes the subprocess and avoids a cache stampede under concurrency.
  const changedCache: ChangedCache = new Map();
  const pagesNeedingGit = pages.filter((page) =>
    page.frontmatter?.references.some((ref) => !ref.body_hash),
  );
  const shas = new Set(
    pagesNeedingGit
      .map((p) => (p.frontmatter ? driftBaselineSha(p.frontmatter) : null))
      .filter((s): s is string => !!s),
  );
  // The untracked listing is unioned into every baseline set, so failing to
  // list it silently answers "unchanged" for a hashless Reference into a file
  // written after generation — the ADR-0028 window it exists to close. Warm it
  // here too: once per sweep rather than once per racing worker, and where its
  // failure can still be seen by the deterministic flag.
  const needsUntracked = pagesNeedingGit.length > 0;
  await Promise.all([
    ...[...shas].map(async (sha) => {
      const changed = await git.changedFilesSince(cwd, sha);
      if (changed === null) deterministic = false;
      changedCache.set(sha, changed);
    }),
    ...(needsUntracked
      ? [
          (async () => {
            const listings = await gitFileListings(git, cwd);
            if (listings === null) deterministic = false;
            changedCache.set(UNTRACKED_KEY, listings?.untracked ?? null);
            changedCache.set(KNOWN_KEY, listings?.known ?? null);
          })(),
        ]
      : []),
  ]);

  // (2) One read and (3) one parse per distinct file, shared across all pages.
  const files: FileCache = new Map();
  const sweepResolver = resolver ?? createSweepResolver();

  // (4) Drift pages with bounded concurrency; keep results in input order.
  const out = await mapBounded(pages, SWEEP_CONCURRENCY, (page) =>
    checkOnePageDetailed(page, cwd, changedCache, sweepResolver, files, git, () => {
      deterministic = false;
    }),
  );
  return { rows: out, deterministic };
}

/**
 * {@link checkAllPagesDetailed} behind the process-level content-keyed cache
 * and in-flight dedup of `sweep-cache.ts` (COD-perf).
 */
export async function checkAllPagesDetailedCached(
  target: WikiTarget,
  opts?: SweepOptions,
): Promise<PageDriftDetail[]> {
  const git = opts?.git ?? systemGit;
  return servedFromSweepCache(
    target,
    git,
    opts?.pages ?? loadCorpus(target.wikiDir),
    (pages) => sweepAllPages(target.cwd, git, pages, opts?.resolver),
  );
}
