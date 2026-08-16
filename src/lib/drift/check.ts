/**
 * View-time half of drift detection (ADR-0002). Classifies every Reference of
 * a page against the current working tree and rolls the page up to one of:
 *
 *   fresh   — every reference resolves and matches its captured hash
 *   stale   — everything still resolves, but cited content changed
 *   broken  — at least one reference no longer resolves at all
 *   unknown — we genuinely can't tell (no captured hash and no Git evidence
 *              for that path)
 *
 * Git is an optimization and a fallback, never the source of truth: a captured
 * hash always decides its own reference, and git only spares us the work of
 * resolving a reference that has no hash to compare (references generated
 * before hash capture existed, which degrade to a file-level git answer
 * instead of lying about per-symbol freshness). `git diff` cannot see
 * untracked files, so the changed set is unioned with them before any
 * hash-less reference is judged by it.
 */

import { createHash } from "node:crypto";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import { systemGit, type GitPort } from "@/lib/git";
import { roleOf, type Frontmatter, type Reference } from "@/lib/wiki/schema";
import type { LoadedPage } from "@/lib/wiki/wiki-pages";
import {
  langForPath,
  indexSymbols,
  selectDeclaration,
  OversizedSourceError,
  type SymbolResolver,
  type ResolvedSymbol,
} from "./treesitter";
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

/** Frontmatter paths are posix-style; keep the changed-set lookups comparable. */
function posix(path: string): string {
  return path.replace(/\\/g, "/");
}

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
 * Probe a symbol reference's current structural state. The orchestrator's one
 * optimization lives here: resolution is skipped for a reference git says sits
 * in an untouched file *and* that has no captured hash — nothing but git could
 * have decided it anyway. A reference that carries a hash is always resolved,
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
 * citations over 252 distinct paths here), and without this each citation
 * re-read its file from disk. Scoped to one sweep so it never outlives the
 * working-tree snapshot the sweep read.
 */
export type FileCache = Map<string, Promise<ProjectFile>>;

/** Bound per-reference file/symbol work without changing result order. */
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

  const normalizedPath = posix(ref.path);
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
  const out = new Array<RefDrift>(references.length);
  let infrastructureFailure = false;
  let next = 0;
  const worker = async (): Promise<void> => {
    for (let i = next++; i < references.length; i = next++) {
      const checked = await checkReferenceWithMetadata(
        references[i],
        changed,
        cwd,
        resolver,
        files,
        known,
      );
      out[i] = checked.drift;
      if (checked.infrastructureFailure) infrastructureFailure = true;
    }
  };
  await Promise.all(
    Array.from(
      { length: Math.min(REFERENCE_CONCURRENCY, references.length) },
      worker,
    ),
  );
  return { refs: out, infrastructureFailure };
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
 * Resolve a reference to a {@link Probe} — all the file I/O, line slicing, and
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

/**
 * The git baseline a page's drift is measured from. Revalidation metadata is
 * separate from generation authorship (ADR-0039): its SHA is safe as the git
 * baseline only when the verified snapshot was committed-clean; otherwise
 * captured hashes remain authoritative and the older generation baseline keeps
 * git from skipping dirty evidence. One encoding, so the sweep's pre-warm
 * cannot key its cache on a different sha than the check looks up.
 */
export function driftBaselineSha(
  frontmatter: Pick<
    Frontmatter,
    "generated_at_sha" | "verified_at_sha" | "verified_source_clean"
  >,
): string {
  return frontmatter.verified_source_clean && frontmatter.verified_at_sha
    ? frontmatter.verified_at_sha
    : frontmatter.generated_at_sha;
}

/**
 * Cache slot for the untracked-file listing. `git diff <sha>` never reports a
 * path git doesn't track, so an unfixed changed-set answers "unchanged" for a
 * file that was written after generation and never committed — the ADR-0028
 * window, where the agent documents code before committing it. A git sha is
 * hex, so this shares `changedCache` without ever colliding with one.
 */
const UNTRACKED_KEY = "\0codewiki-untracked";
/** Cache slot for the union of tracked + visible-untracked paths. */
const KNOWN_KEY = "\0codewiki-known";
/** Prefix for one changed∪untracked union per baseline SHA. */
const UNION_KEY_PREFIX = "\0codewiki-union:";

type ChangedCache = Map<string, Set<string> | null>;
type UnionMemo = {
  raw: Set<string>;
  untracked: Set<string> | null;
  known: Set<string> | null;
  union: Set<string>;
};

/** Keep union provenance beside the caller-visible cache so replacement of a
 * raw changed set cannot accidentally serve an old union as fresh evidence. */
const unionMemos = new WeakMap<ChangedCache, Map<string, UnionMemo>>();

type GitFileListings = {
  untracked: Set<string>;
  known: Set<string>;
};

/** List Git's two views once, normalizing the path vocabulary at the seam. */
async function gitFileListings(
  git: GitPort,
  cwd: string,
): Promise<GitFileListings | null> {
  const [withUntracked, tracked] = await Promise.all([
    git.listFiles(cwd, { untracked: true }),
    git.listFiles(cwd),
  ]);
  if (!withUntracked || !tracked) return null;
  const trackedSet = new Set(tracked.map(posix));
  const visibleSet = new Set(withUntracked.map(posix));
  const untracked = new Set(
    [...visibleSet].filter((path) => !trackedSet.has(path)),
  );
  return {
    untracked,
    known: new Set([...trackedSet, ...visibleSet]),
  };
}

type BaselineResult = {
  changed: Set<string> | null;
  /** null means Git could not establish tracked/visible membership. */
  known: Set<string> | null;
};

/**
 * The changed-file set for one baseline, unioned with the untracked paths git
 * omits — memoized in `changedCache` so a sweep pays for each at most once.
 * The untracked listing walks the whole worktree, so it is fetched only when
 * the page actually has a reference git would decide: one carrying no hash.
 */
async function baselineChangedSet(
  git: GitPort,
  cwd: string,
  sha: string,
  needsUntracked: boolean,
  changedCache?: ChangedCache,
): Promise<BaselineResult> {
  let changed: Set<string> | null;
  if (changedCache?.has(sha)) {
    changed = changedCache.get(sha)!;
  } else {
    changed = await git.changedFilesSince(cwd, sha);
    changedCache?.set(sha, changed);
  }
  if (!needsUntracked || changed === null) {
    return { changed, known: null };
  }

  let untracked: Set<string> | null;
  let known: Set<string> | null;
  if (changedCache?.has(UNTRACKED_KEY) && changedCache.has(KNOWN_KEY)) {
    untracked = changedCache.get(UNTRACKED_KEY)!;
    known = changedCache.get(KNOWN_KEY)!;
  } else {
    const listings = await gitFileListings(git, cwd);
    untracked = listings?.untracked ?? null;
    known = listings?.known ?? null;
    changedCache?.set(UNTRACKED_KEY, untracked);
    changedCache?.set(KNOWN_KEY, known);
  }
  const unionKey = `${UNION_KEY_PREFIX}${sha}`;
  const memo = changedCache ? unionMemos.get(changedCache)?.get(sha) : undefined;
  if (
    memo &&
    changedCache?.has(unionKey) &&
    memo.raw === changed &&
    memo.untracked === untracked &&
    memo.known === known
  ) {
    return { changed: memo.union, known };
  }
  if (!untracked || untracked.size === 0) {
    const union = changed;
    changedCache?.set(unionKey, changed);
    if (changedCache) {
      const bySha = unionMemos.get(changedCache) ?? new Map<string, UnionMemo>();
      bySha.set(sha, { raw: changed, untracked, known, union });
      unionMemos.set(changedCache, bySha);
    }
    return { changed: union, known };
  }
  const union = new Set([...changed, ...untracked]);
  changedCache?.set(unionKey, union);
  if (changedCache) {
    const bySha = unionMemos.get(changedCache) ?? new Map<string, UnionMemo>();
    bySha.set(sha, { raw: changed, untracked, known, union });
    unionMemos.set(changedCache, bySha);
  }
  return { changed: union, known };
}

type CheckedPageDrift = {
  report: DriftReport;
  infrastructureFailure: boolean;
};

async function checkPageDriftWithMetadata(
  frontmatter: PageDriftInput,
  cwd: string,
  /** Optional pre-computed changed-file set, keyed per {@link driftBaselineSha}
   *  — lets checkAllPages run one git diff per distinct sha, not per page. */
  changedCache?: Map<string, Set<string> | null>,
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
  // per citation. Both caches are scoped to this call — a single working-tree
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
  // The shared Promise cache still makes concurrent citations of one path read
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
  changedCache?: Map<string, Set<string> | null>,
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
  generated_at_sha: string | null;
  state: RefStatus;
  refs: RefDrift[];
};

/**
 * The "check all" surface from ADR-0002: roll every page in the wiki up to
 * its drift state. Drives the sidebar's per-page freshness dots. Pages whose
 * frontmatter can't be parsed report "unknown" rather than failing the lot.
 */
export async function checkAllPages(
  cwd: string,
  wikiDir: string,
  opts?: { git?: GitPort; resolver?: SymbolResolver },
): Promise<PageDriftSummary[]> {
  const detailed = await checkAllPagesDetailed(cwd, wikiDir, opts);
  return detailed.map(({ slug, state }) => ({ slug, state }));
}

/**
 * A {@link SymbolResolver} that parses each distinct cited file once and
 * answers every symbol query for it from the cached index. Scoped to one sweep
 * so it never outlives the working-tree snapshot the sweep read — which is also
 * what makes the cited path a sound cache key. This is the sweep's core
 * optimization: the dashboard cites 479 symbols across only ~140 distinct
 * files, so a naive per-citation resolver parses each file ~3.4x.
 *
 * Exported so every multi-reference drift caller (catch-up, refresh, repair,
 * capability search) can share one resolver across a batch instead of
 * re-deriving the pattern.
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
  changedCache: Map<string, Set<string> | null>,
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
    generated_at_sha: null,
    state: "unknown",
    refs: [],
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
      generated_at_sha: fm.generated_at_sha,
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

/**
 * Full per-reference detail for every page — the drift dashboard's data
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
 *   2. One read per distinct cited file, shared across every citation of it.
 *   3. One tree-sitter parse per distinct source file, shared across every
 *      citation via {@link createSweepResolver} (~3.4x fewer parses here).
 *   4. Pages drift with bounded concurrency, overlapping their file I/O.
 * Output order matches `loadWikiPages` regardless of completion order.
 */
export async function checkAllPagesDetailed(
  cwd: string,
  wikiDir: string,
  /** `pages` reuses a corpus the caller already read (COD-47's shared-read
   *  pattern) — the cached wrapper below reads it once for its key and again
   *  here would be a second full-directory sweep. */
  opts?: { git?: GitPort; pages?: LoadedPage[]; resolver?: SymbolResolver },
): Promise<PageDriftDetail[]> {
  const { loadWikiPages } = await import("@/lib/wiki/wiki-pages");
  const git = opts?.git ?? systemGit;
  const pages = opts?.pages ?? (await loadWikiPages(wikiDir));
  return (await sweepAllPages(cwd, git, pages, opts?.resolver)).rows;
}

/**
 * The sweep proper, reporting whether every input answered honestly.
 * `deterministic` is false when any page's check *threw* (a locked file, a
 * transient fs error — the row degraded to "unknown" for reasons that are not
 * a function of the content), any baseline `git diff` returned null (a git
 * timeout degrades every hash-less reference on that baseline), or the
 * untracked listing failed (which silently answers "unchanged" for a
 * hash-less reference into an uncommitted file). A dangling baseline sha also
 * reads as null and forfeits caching — over-conservative, but
 * indistinguishable from a transient failure from here, and the cost is a
 * recompute, never a wrong answer.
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
  const changedCache = new Map<string, Set<string> | null>();
  const pagesNeedingGit = pages.filter((page) =>
    page.frontmatter?.references.some((ref) => !ref.body_hash),
  );
  const shas = new Set(
    pagesNeedingGit
      .map((p) => (p.frontmatter ? driftBaselineSha(p.frontmatter) : null))
      .filter((s): s is string => !!s),
  );
  // The untracked listing is unioned into every baseline set, so failing to
  // list it silently answers "unchanged" for a hash-less reference into a file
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
  const out = new Array<PageDriftDetail>(pages.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    for (let i = next++; i < pages.length; i = next++) {
      out[i] = await checkOnePageDetailed(
        pages[i],
        cwd,
        changedCache,
        sweepResolver,
        files,
        git,
        () => {
          deterministic = false;
        },
      );
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(SWEEP_CONCURRENCY, pages.length) }, worker),
  );
  return { rows: out, deterministic };
}

/**
 * Every distinct project path the loaded pages cite — derived from
 * frontmatter, not from a sweep result, so it can be computed (and stamped)
 * *before* the sweep reads anything. Pages whose frontmatter doesn't parse
 * cite nothing, deterministically.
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
 * braces. {@link repositoryContentKey} sees tracked, dirty, and untracked
 * files, but `git ls-files` never reports *ignored* paths, so a citation into
 * generated-but-ignored code could change without moving the key. Stat is the
 * cheapest signal that catches it; any stamp mismatch forces a full re-sweep,
 * so a false positive costs a recompute, never a stale verdict.
 *
 * Taken once per request, *before* the sweep reads anything, and then used for
 * all three decisions (serve the cache, share a running sweep, store a
 * result): a write racing the sweep is recorded as a difference rather than as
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
  result: PageDriftDetail[];
};

/** One cached sweep per (cwd, wikiDir) target; the app serves one wiki at a
 *  time, so a single slot per target is the whole working set. */
const sweepCache = new Map<string, SweepCacheEntry>();
const sweepInFlight = new Map<string, Promise<PageDriftDetail[]>>();

/** Test/diagnostic hook. */
export function _clearSweepCache(): void {
  sweepCache.clear();
  sweepInFlight.clear();
}

/**
 * {@link checkAllPagesDetailed} behind a process-level content-keyed cache and
 * in-flight dedup (COD-perf). The sweep is the most expensive read in the app
 * — hundreds of file reads, tree-sitter parses, and git subprocesses — and
 * every consumer (the sidebar rollup on each layout mount, the graph drift
 * overlay on each enable, the drift dashboard, all concurrently on a hard
 * /wiki/drift load) recomputed it from scratch; the route's ETag only ever
 * saved response bytes.
 *
 * Cache discipline, same as `loadImportGraph`: the key is content, never a
 * clock — {@link repositoryContentKey} (HEAD + dirty/untracked digests, so any
 * source change moves it) joined with a digest of every wiki page's bytes (so
 * any page change moves it even when the wiki dir is gitignored). Cited-file
 * stat stamps, captured before the sweep, close the one path the key cannot
 * see (ignored files). Three refusals keep the cache honest:
 *
 *   - No repository identity → no caching *and no sharing*: an in-flight
 *     sweep can't be proven to describe the content this caller would read.
 *   - Dedup is keyed by content *and* by the cited-file stamps, not by target
 *     (`loadImportGraph`'s pending-map discipline): a caller whose writes just
 *     moved either signal never attaches to a sweep of content it can prove is
 *     not its own. Sharing on the key alone would re-open the gap the stamps
 *     exist to close, since a running sweep's ignored-file reads are older
 *     than a joiner's request.
 *   - A non-deterministic sweep (a check threw, resolver infrastructure
 *     failed, or a baseline diff nulled) is served but never stored — the
 *     per-request sweep always self-healed on the next request, and caching
 *     must not undo that. Deterministic domain outcomes such as gone or
 *     ambiguous symbols remain cacheable Unknown/Broken rows.
 *
 * Callers treat the returned rows as immutable — the route serializes them and
 * the dashboard renders them; a mutating caller must use the uncached sweep.
 */
export async function checkAllPagesDetailedCached(
  cwd: string,
  wikiDir: string,
  /** `pages` reuses a corpus the caller already read (COD-47) — the drift
   *  dashboard shares one read across this sweep, the format sweep, and the
   *  page graph. */
  opts?: { git?: GitPort; pages?: LoadedPage[]; resolver?: SymbolResolver },
): Promise<PageDriftDetail[]> {
  const git = opts?.git ?? systemGit;
  const { loadWikiPages } = await import("@/lib/wiki/wiki-pages");
  const { repositoryContentKey } = await import(
    "@/lib/wiki/repository-content"
  );
  const [repoKey, pages] = await Promise.all([
    repositoryContentKey(cwd, git),
    opts?.pages ?? loadWikiPages(wikiDir),
  ]);
  if (repoKey === null) {
    return (await sweepAllPages(cwd, git, pages, opts?.resolver)).rows;
  }

  const corpus = createHash("sha1");
  for (const page of pages) {
    corpus.update(page.slug).update("\0").update(page.source).update("\0");
  }
  const key = `${repoKey}\0${corpus.digest("hex")}`;
  const target = `${cwd}\0${wikiDir}`;
  // One stat pass, taken before any read, decides all three questions below.
  const stamps = await stampPaths(cwd, citedPaths(pages));

  const hit = sweepCache.get(target);
  if (hit && hit.key === key && stampsEqual(hit.stamps, stamps)) {
    return hit.result;
  }

  // A cited *ignored* file that churns during a sweep costs dedup (each caller
  // observing different bytes runs its own sweep) rather than correctness.
  // Tracked-file churn already behaves this way via the content key.
  const id = `${target}\0${key}\0${stampsDigest(stamps)}`;
  const inflight = sweepInFlight.get(id);
  if (inflight) return inflight;

  const run = (async () => {
    const { rows, deterministic } = await sweepAllPages(
      cwd,
      git,
      pages,
      opts?.resolver,
    );
    if (deterministic) sweepCache.set(target, { key, stamps, result: rows });
    return rows;
  })();

  sweepInFlight.set(id, run);
  try {
    return await run;
  } finally {
    sweepInFlight.delete(id);
  }
}
