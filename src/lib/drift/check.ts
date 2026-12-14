/**
 * View-time half of drift detection. Classifies every Reference of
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
 *
 * Every check runs against an **Evidence placement** its caller opened once
 * for the request; nothing here opens one. A Reference whose
 * Evidence or Location commit is placed newer than HEAD is **Checkout
 * behind** and is not compared: its file is not read, its symbol not
 * resolved, git not asked. Every other class, a placement failure included,
 * is compared exactly as before, so only a positively newer value can take a
 * Reference out of the comparison, and Broken is still computed over every
 * Reference the checkout can compare.
 */

import { systemGit, type GitPort } from "@/lib/git";
import { mapBounded } from "@/lib/util/async";
import type { LruMap } from "@/lib/util/memo";
import { toPosixPath } from "@/lib/util/path";
import type { CloneFacts, EvidencePlacement } from "@/lib/wiki/placement/evidence-placement";
import {
  summarizePagePlacement,
  UNPLACED,
  type CloneIdentity,
  type PagePlacementSummary,
  type Placement,
} from "@/lib/wiki/placement/placement-summary";
import { roleOf, type Frontmatter, type Reference, type Role } from "@/lib/wiki/page/schema";
import type { WikiTarget } from "@/lib/wiki/store/target";
import type { LoadedPage } from "@/lib/wiki/store/wiki-pages";
import {
  baselineChangedSet,
  changedEntry,
  driftBaselineSha,
  gitBaselineFor,
  gitFileListings,
  KNOWN_KEY,
  pageEvidenceValues,
  referenceEvidenceValues,
  UNTRACKED_KEY,
  type ChangedCache,
} from "./baseline";
import { servedFromSweepCache } from "./sweep-cache";
import { langForPath } from "@/lib/code/treesitter";
import {
  indexSymbols,
  OversizedSourceError,
  selectDeclaration,
  type SymbolResolver,
} from "@/lib/code/symbol-index";
import type { ResolvedSymbol } from "@/lib/code/symbol";
import {
  classifyReference,
  rollUpPageState,
  type Detail,
  type NotCompared,
  type RefDrift,
  type RefStatus,
  type SymbolResolution,
} from "./classify";
import {
  createFileCache,
  readProjectFile,
  readProjectFileCached,
  sliceLines,
  type ProjectFile,
} from "@/lib/code/read-source";

// The drift rule and its roll-up live in classify.ts (COD-45). The roll-up
// itself is deliberately *not* re-exported: since COD-167 the Page-level state
// has exactly one entry point, `checkPageDrift`, which derives the coarse policy
// from the Page's Role. A surface that rolled its own refs up separately could
// disagree with it again.
export type { RefDrift, RefStatus };

export type DriftReport = {
  state: RefStatus;
  refs: RefDrift[];
};

/** One Page's Drift, with the placement of the evidence values it was judged on. */
export type PageDriftReport = DriftReport & { placement: PagePlacementSummary };

/**
 * What placement decided for one Reference: `newer` when it is Checkout
 * behind and must not be compared, else null (compare it).
 */
export type RefPlacement = { newer: NotCompared | null };

/** Compare this Reference: placement found none of its values newer than HEAD. */
export const COMPARED: RefPlacement = Object.freeze({ newer: null });

/**
 * One Reference's {@link RefPlacement}, from the placement of its evidence
 * values. The Evidence commit is named before the Location commit when both
 * are newer. A value the map lacks, or could not place, is compared.
 */
export function referencePlacement(
  frontmatter: Pick<Frontmatter, "generated_at_sha" | "verified_at_sha">,
  ref: Pick<Reference, "located_at">,
  placed: ReadonlyMap<string, Placement>,
): RefPlacement {
  for (const { kind, value } of referenceEvidenceValues(frontmatter, ref)) {
    if (placed.get(value)?.class === "newer") {
      return { newer: { cause: "checkout-behind", value: kind, commit: value } };
    }
  }
  return COMPARED;
}

/**
 * Git could not place a value. It is still compared, but the outcome is not a
 * function of the content, so a sweep holding it must not be cached.
 */
function placementFailed(placement: Placement | undefined): boolean {
  return (
    placement?.class === "unknown" &&
    (placement.cause === "git-timed-out" || placement.cause === "git-failed")
  );
}

/** A Page's placed values and the clone facts they were placed against. */
type PlacedValues = {
  placed: ReadonlyMap<string, Placement>;
  facts: Pick<CloneFacts, "history" | "basis" | "codeRoot" | "identityError">;
};

/**
 * What every Page's summary carries about the clone's code identity
 * (`code.root`): a shallow Wiki repository clone cannot verify
 * it, and a clone that failed the check is another repository, or reads an
 * unusable value. Both are the clone's, so they hold for a Page nothing of
 * which was placed, too.
 */
function cloneIdentity(facts: PlacedValues["facts"]): CloneIdentity {
  return {
    codeRootUnverifiable: facts.codeRoot.state === "unverifiable-shallow",
    wrongRepository: facts.identityError !== null,
  };
}

/**
 * The values checking a Page places: every evidence value, plus the git
 * baseline when a hashless Reference might ask for it. A fully hashed Page
 * never diffs, so it never pays to place a baseline.
 */
function valuesToPlace(frontmatter: PageDriftInput): string[] {
  const values = pageEvidenceValues(frontmatter);
  if (frontmatter.references.some((ref) => !ref.body_hash)) {
    values.push(driftBaselineSha(frontmatter));
  }
  return values;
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
export type FileCache = LruMap<string, Promise<ProjectFile>>;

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
  refPlacement: RefPlacement,
  changed: Set<string> | null,
  cwd: string,
  resolver: SymbolResolver,
  files?: FileCache,
  known?: Set<string> | null,
  baselineTimedOut = false,
): Promise<CheckedReference> {
  // Before any read: the working tree predates what the Page describes, so no
  // file, symbol or git answer about it could be evidence. Not an
  // infrastructure failure: placement answered, and answers the same next time.
  if (refPlacement.newer) {
    return {
      drift: classifyReference(ref, { file: "not-compared", notCompared: refPlacement.newer }),
      infrastructureFailure: false,
    };
  }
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
    drift: classifyReference(ref, { file: "ok", fileChanged, detail, baselineTimedOut }),
    infrastructureFailure: isResolverInfrastructureFailure(detail),
  };
}

async function checkReferencesBounded(
  references: Reference[],
  /**
   * Each Reference's placement, derived from its own content (the anchor and
   * its `located_at`), never from its index: a narrowed sweep holds a subset.
   */
  placementOf: (ref: Reference) => RefPlacement,
  changed: Set<string> | null,
  known: Set<string> | null,
  baselineTimedOut: boolean,
  cwd: string,
  resolver: SymbolResolver,
  files: FileCache,
): Promise<CheckedReferences> {
  const checked = await mapBounded(references, REFERENCE_CONCURRENCY, (ref) =>
    checkReferenceWithMetadata(
      ref,
      placementOf(ref),
      changed,
      cwd,
      resolver,
      files,
      known,
      baselineTimedOut,
    ),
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
 * Exported for capability search, which drift-checks one symbol
 * Reference per hit with no git baseline (`changed: null`) — the captured
 * hashes are the source of truth there, exactly as they are here. Its
 * `refPlacement` comes from the owning Page's evidence values
 * ({@link referencePlacement}), so a Checkout-behind hit is Unknown by the
 * same rule the reader applies.
 */
export async function checkReference(
  ref: Reference,
  changed: Set<string> | null,
  cwd: string,
  resolver: SymbolResolver,
  refPlacement: RefPlacement,
  files?: FileCache,
  /** Tracked + visible-untracked paths; null/omitted means membership unknown. */
  known?: Set<string> | null,
): Promise<RefDrift> {
  return (
    await checkReferenceWithMetadata(ref, refPlacement, changed, cwd, resolver, files, known)
  ).drift;
}

type CheckedPageDrift = {
  report: PageDriftReport;
  infrastructureFailure: boolean;
};

async function checkPageDriftWithMetadata(
  frontmatter: PageDriftInput,
  cwd: string,
  /** This Page's values, already placed: by the sweep for every Page at once,
   *  or by {@link checkPageDrift} for this one. */
  where: PlacedValues,
  /** Optional pre-computed changed-file set, keyed per {@link gitBaselineFor}
   *  sha — lets a sweep run one git diff per distinct baseline, not per page. */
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
  const files = opts?.files ?? createFileCache();
  const git = opts?.git ?? systemGit;
  const placementOf = (ref: Reference) => referencePlacement(frontmatter, ref, where.placed);
  // Only a hashless Reference that will be probed asks git anything: a
  // Checkout-behind one is never compared, so it never needs a diff.
  const needsGit = frontmatter.references.some(
    (ref) => !ref.body_hash && placementOf(ref).newer === null,
  );
  const baseline = needsGit
    ? await baselineChangedSet(
        git,
        cwd,
        gitBaselineFor(frontmatter, where.placed, where.facts.history),
        true,
        changedCache,
      )
    : { changed: null, known: null };

  // References are independent; overlap their file I/O with a fixed ceiling.
  // The shared Promise cache still makes concurrent References to one path read
  // and parse it once, and indexed assignment preserves frontmatter order.
  const checked = await checkReferencesBounded(
    frontmatter.references,
    placementOf,
    baseline.changed,
    baseline.known,
    baseline.timedOut === true,
    cwd,
    resolver,
    files,
  );

  const state = rollUpPageState(checked.refs, roleOf(frontmatter));
  const evidence = pageEvidenceValues(frontmatter);
  const placementFailure =
    evidence.some((value) => placementFailed(where.placed.get(value))) ||
    (needsGit && placementFailed(where.placed.get(driftBaselineSha(frontmatter))));

  return {
    report: {
      state,
      refs: checked.refs,
      placement: summarizePagePlacement(
        evidence,
        where.placed,
        where.facts.basis?.trunk ?? null,
        cloneIdentity(where.facts),
      ),
    },
    infrastructureFailure: checked.infrastructureFailure || placementFailure,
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

/**
 * Drift one Page against `scope.placement`, which the caller opened once for
 * its request and shares with whatever else that request reads (Lag, the basis
 * label, HEAD), so no two of them can describe different commits. The Page's
 * values are placed in one call.
 */
export async function checkPageDrift(
  frontmatter: PageDriftInput,
  scope: { cwd: string; placement: EvidencePlacement },
  opts?: {
    changedCache?: ChangedCache;
    resolver?: SymbolResolver;
    git?: GitPort;
    files?: FileCache;
  },
): Promise<PageDriftReport> {
  const placed = await scope.placement.place(valuesToPlace(frontmatter));
  return (
    await checkPageDriftWithMetadata(
      frontmatter,
      scope.cwd,
      { placed, facts: scope.placement.facts },
      opts?.changedCache,
      opts,
    )
  ).report;
}

export type PageDriftSummary = {
  slug: string;
  state: RefStatus;
};

/** What the wiki-wide rollup (`/api/drift?all=1`) answers: every Page's state. */
export type DriftRollupAnswer = { pages: PageDriftSummary[] };

export type PageDriftDetail = {
  id: string | null;
  slug: string;
  /** Falls back to the slug when frontmatter can't be parsed. */
  title: string;
  type: string | null;
  /**
   * The Page's Role, resolved through `roleOf` as the roll-up resolved it;
   * null when the frontmatter could not be read. The wiki freshness summary
   * measures Area Pages apart by it.
   */
  role: Role | null;
  generated_at_sha: string | null;
  /** The Revalidation stamp. With `generated_at_sha` it names the Freshness
   *  anchor Lag counts from (`freshnessAnchor`). */
  verified_at_sha: string | null;
  state: RefStatus;
  refs: RefDrift[];
  /**
   * Where the Page's evidence values sit in this clone, summarized for the
   * verdict; {@link UNPLACED} on an unreadable row.
   */
  placement: PagePlacementSummary;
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
  where: PlacedValues,
  changedCache: ChangedCache,
  resolver: SymbolResolver,
  files: FileCache,
  git?: GitPort,
  /** Reports transient trouble (a locked file, an EMFILE, resolver
   * infrastructure failure, or a value git could not place), not
   * deterministic domain Unknown results. */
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
    // Nothing of the Page was placed, but the clone's code identity is the
    // clone's, and holds for this row too.
    placement: { ...UNPLACED, ...cloneIdentity(where.facts) },
    unreadable: true,
  };
  const fm = page.frontmatter;
  if (!fm) return unknownRow;
  try {
    const checked = await checkPageDriftWithMetadata(fm, cwd, where, changedCache, {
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
      placement: report.placement,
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
 * `placement` is the caller's, opened once for its request: the sweep places
 * against it and never opens its own, so the rows, the cache key and the
 * caller's Lag and basis label all describe one reading of the clone.
 *
 * Five sweep-wide optimizations over a naive per-page/per-ref loop (COD-perf):
 *   0. Every distinct evidence value and baseline sha is placed in one call,
 *      before the page loop.
 *   1. Every needed baseline's `git diff` runs once, up front, in parallel —
 *      the page loop then only reads a fully-populated cache. The fully hashed
 *      pages are excluded because their captured hashes are authoritative and
 *      classification never consults git, and so are Pages whose every
 *      hashless Reference is Checkout behind. The key is
 *      {@link gitBaselineFor}'s full sha, the same one the check looks up:
 *      keyed on `generated_at_sha` alone, every Revalidated page missed the
 *      cache and spawned its own `git diff` from inside the worker pool.
 *   2. One read per distinct cited file, shared across every Reference to it.
 *   3. One tree-sitter parse per distinct source file, shared across every
 *      Reference via {@link createSweepResolver} (~3.4x fewer parses here).
 *   4. Pages drift with bounded concurrency, overlapping their file I/O.
 * Output order matches `loadWikiPages` regardless of completion order.
 */
export async function checkAllPagesDetailed(
  target: WikiTarget,
  placement: EvidencePlacement | Promise<EvidencePlacement>,
  opts?: SweepOptions,
): Promise<PageDriftDetail[]> {
  const git = opts?.git ?? systemGit;
  const [pages, opened] = await Promise.all([opts?.pages ?? loadCorpus(target.wikiDir), placement]);
  return (await sweepAllPages(target.cwd, git, pages, opened, opts?.resolver)).rows;
}

/** Read the wiki corpus lazily, so `drift/` keeps no eager edge into the page
 *  reader (the barrel is imported by the Live endpoint's bundle). */
async function loadCorpus(wikiDir: string): Promise<LoadedPage[]> {
  const { loadWikiPages } = await import("@/lib/wiki/store/wiki-pages");
  return loadWikiPages(wikiDir);
}

/**
 * The sweep proper, reporting whether every input answered honestly.
 * `deterministic` is false when any page's check *threw* (a locked file, a
 * transient fs error — the row degraded to "unknown" for reasons that are not
 * a function of the content), git could not place one of a page's values, any
 * baseline `git diff` returned null (a git timeout degrades every hashless
 * Reference on that baseline), or the untracked listing failed (which silently
 * answers "unchanged" for a hashless Reference into an uncommitted file). A
 * dangling baseline sha also reads as null and forfeits caching —
 * over-conservative, but indistinguishable from a transient failure from here,
 * and the cost is a recompute, never a wrong answer.
 */
async function sweepAllPages(
  cwd: string,
  git: GitPort,
  pages: LoadedPage[],
  placement: EvidencePlacement,
  resolver?: SymbolResolver,
): Promise<{ rows: PageDriftDetail[]; deterministic: boolean }> {
  let deterministic = true;

  // (0) Place every distinct value once, so the pre-warm below and each
  // page's check read one answer per value.
  const toPlace = new Set<string>();
  for (const page of pages) {
    if (page.frontmatter) for (const value of valuesToPlace(page.frontmatter)) toPlace.add(value);
  }
  const where: PlacedValues = {
    placed: toPlace.size > 0 ? await placement.place([...toPlace]) : new Map(),
    facts: placement.facts,
  };

  // (1) One git diff per distinct baseline, all at once, before the page
  // loop — dedupes the subprocess and avoids a cache stampede under
  // concurrency. Asked only for the shas a check will look up: those of Pages
  // with a hashless Reference that is probed, and only once placed.
  const changedCache: ChangedCache = new Map();
  const shas = new Set<string>();
  for (const page of pages) {
    const fm = page.frontmatter;
    if (!fm) continue;
    const probesGit = fm.references.some(
      (ref) => !ref.body_hash && referencePlacement(fm, ref, where.placed).newer === null,
    );
    const sha = probesGit ? gitBaselineFor(fm, where.placed, where.facts.history) : null;
    if (sha) shas.add(sha);
  }
  // The untracked listing is unioned into every baseline set, so failing to
  // list it silently answers "unchanged" for a hashless Reference into a file
  // written after generation — the uncommitted-code window it exists to close.
  // Warm it here too: once per sweep rather than once per racing worker, and
  // where its failure can still be seen by the deterministic flag. A check
  // consults it only through a diff, so a sweep that diffs nothing never lists.
  const needsUntracked = shas.size > 0;
  await Promise.all([
    ...[...shas].map(async (sha) => {
      const changed = changedEntry(await git.changedFilesSince(cwd, sha));
      if (!(changed instanceof Set)) deterministic = false;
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
  const files: FileCache = createFileCache();
  const sweepResolver = resolver ?? createSweepResolver();

  // (4) Drift pages with bounded concurrency; keep results in input order.
  const out = await mapBounded(pages, SWEEP_CONCURRENCY, (page) =>
    checkOnePageDetailed(page, cwd, where, changedCache, sweepResolver, files, git, () => {
      deterministic = false;
    }),
  );
  return { rows: out, deterministic };
}

/**
 * {@link checkAllPagesDetailed} behind the process-level content-keyed cache
 * and in-flight dedup of `sweep-cache.ts` (COD-perf). The cache keys on
 * `placement`'s facts and hands the same object to the sweep it runs.
 */
export async function checkAllPagesDetailedCached(
  target: WikiTarget,
  placement: EvidencePlacement | Promise<EvidencePlacement>,
  opts?: SweepOptions,
): Promise<PageDriftDetail[]> {
  const git = opts?.git ?? systemGit;
  return servedFromSweepCache(
    target,
    git,
    placement,
    opts?.pages ?? loadCorpus(target.wikiDir),
    (pages, placed) => sweepAllPages(target.cwd, git, pages, placed, opts?.resolver),
  );
}
