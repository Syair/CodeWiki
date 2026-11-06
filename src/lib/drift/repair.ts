/**
 * Repair proposals for Broken references — the exit from the Broken state.
 *
 * Broken means the anchor no longer resolves: the symbol was renamed, moved,
 * or deleted; the file disappeared; or a cited line range fell off the end of
 * the file. Regeneration can't help (nothing to anchor on), so this module
 * finds where the cited code went and proposes new anchors:
 *
 *   - symbol refs: resolve the symbol across the project's source files,
 *     ranked by how well the found declaration matches what was originally
 *     cited (exact body hash > intact signature > name only)
 *   - lines refs: recover the originally cited text from git
 *     (`git show <generated_at_sha>:<path>`) and search for it verbatim
 *   - file refs: follow git rename detection
 *
 * A repair re-points the anchor; it is not Revalidation. Hashes from a
 * proposal or wire request are never trusted. Existing captured evidence on
 * the persisted original follows the anchor, so changed replacement content
 * remains Stale and hashless originals remain hashless.
 *
 * Read-only by construction: accepting a proposal writes a Page, so it lives
 * in `wiki/refresh/repair-apply.ts` behind Publication (ADR-0047) rather than here.
 *
 * Proposals are made only for a Reference the checkout compared and found
 * Broken. A Checkout-behind Reference (ADR-0059) reads Unknown, so it gets
 * none: its code is newer than this working tree, and a "repair" would
 * re-point it at an older location. The history reads (rename detection, the
 * originally cited text) take the placed `generated_at_sha`, and only where
 * the clone reads historical blobs without a lazy fetch; otherwise they
 * degrade exactly as a git failure does.
 */

import { systemGit, type GitPort } from "@/lib/git";
import { mapBounded } from "@/lib/util/async";
import { toPosixPath } from "@/lib/util/path";
import { openEvidencePlacement, type EvidencePlacement } from "@/lib/wiki/placement/evidence-placement";
import { placedSha } from "@/lib/wiki/placement/placement-summary";
import type { Reference } from "@/lib/wiki/page/schema";
import type { WikiTarget } from "@/lib/wiki/store/target";
import { loadWikiPage } from "@/lib/wiki/store/wiki-pages";
import { checkPageDrift } from "./check";
import { contentHash } from "@/lib/code/hash";
import { langForPath, type LangId } from "@/lib/code/treesitter";
import { defaultSymbolResolver } from "@/lib/code/symbol-index";
import type { ResolvedSymbol } from "@/lib/code/symbol";
import { readProjectFile, sliceLines, type ProjectFile } from "@/lib/code/read-source";

type RepairConfidence = "exact" | "signature" | "rename" | "name";

export type RepairCandidate = {
  /** Proposed replacement anchor; hashes retain original evidence for ranking. */
  ref: Reference;
  confidence: RepairConfidence;
  reason: string;
};

export type RefRepair = {
  /** Index into the page's `references:` list. */
  refIndex: number;
  /** The broken original. */
  ref: Reference;
  /** Why the drift check called it broken. */
  reason: string;
  /** Best matches first. Empty when the cited code is nowhere to be found. */
  candidates: RepairCandidate[];
};

export type PageRepairs = {
  slug: string;
  repairs: RefRepair[];
};

const MAX_CANDIDATES = 5;
/** Hard cap on candidate files read for one page's entire repair proposal. */
export const MAX_PARSED_FILES = 500;
/** Bounded candidate-file reads; results retain their deterministic corpus order. */
export const REPAIR_READ_CONCURRENCY = 16;

type RepairReadFile = (cwd: string, path: string) => Promise<ProjectFile>;

type RepairProposalOptions = {
  git?: GitPort;
  /** Test-only lower bound; never raises the production MAX_PARSED_FILES cap. */
  maxParsedFiles?: number;
  /** Test-only lower bound; never raises the production read-concurrency cap. */
  readConcurrency?: number;
  /** Test seam for instrumenting containment-safe candidate reads. */
  readFile?: RepairReadFile;
  /** A placement already opened on the target; production opens one. */
  placement?: EvidencePlacement;
};

type CandidateCorpus = {
  /** Only paths reserved within the page-level cap are present. */
  files: ReadonlyMap<string, ProjectFile>;
  /** One symbol resolution result is shared across refs citing the same file/name. */
  symbols: Map<string, Promise<ResolvedSymbol | null>>;
};

const CONFIDENCE_RANK: Record<RepairConfidence, number> = {
  exact: 0,
  signature: 1,
  rename: 2,
  name: 3,
};

/**
 * Order candidate files by prior likelihood: the git-rename target of the
 * broken path first, then siblings of the old location, then files sharing
 * the old basename, then everything else.
 */
function rankFiles(
  files: string[],
  brokenPath: string,
  renamedTarget: string | undefined,
): string[] {
  const oldPosix = toPosixPath(brokenPath);
  const slash = oldPosix.lastIndexOf("/");
  const oldDir = slash === -1 ? "" : oldPosix.slice(0, slash + 1);
  const oldBase = oldPosix.slice(slash + 1);
  const tier = (f: string): number => {
    if (f === renamedTarget) return 0;
    if (oldDir !== "" && f.startsWith(oldDir)) return 1;
    if (f.endsWith(`/${oldBase}`) || f === oldBase) return 2;
    return 3;
  };
  return [...files].sort((a, b) => tier(a) - tier(b) || a.localeCompare(b));
}

/** Candidate files for a symbol reference, in its prior-likelihood order. */
function symbolCandidateFiles(
  ref: Extract<Reference, { kind: "symbol" }>,
  projectFiles: string[],
  renamedTarget: string | undefined,
): string[] {
  return rankFiles(
    projectFiles.filter(
      (file) => langForPath(file) !== null && file !== toPosixPath(ref.path),
    ),
    ref.path,
    renamedTarget,
  );
}

/** Candidate files for a lines reference, preserving old-path/rename priority. */
function linesCandidateFiles(
  ref: Extract<Reference, { kind: "lines" }>,
  projectFiles: string[],
  renames: Map<string, string>,
): string[] {
  const oldPosix = toPosixPath(ref.path);
  const base = oldPosix.slice(oldPosix.lastIndexOf("/") + 1);
  const renamedTarget = renames.get(oldPosix);
  return [
    oldPosix,
    ...(renamedTarget ? [renamedTarget] : []),
    ...projectFiles.filter(
      (file) =>
        file !== oldPosix &&
        file !== renamedTarget &&
        (file.endsWith(`/${base}`) || file === base),
    ),
  ];
}

/**
 * Round-robin each broken ref's ranked list. This keeps a broad page with many
 * broken refs from spending the whole corpus budget on the first ref while
 * still visiting every ref's highest-priority paths before general files.
 */
function roundRobinUnique(lists: readonly string[][]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (let rank = 0; ; rank++) {
    let hasItem = false;
    for (const list of lists) {
      const file = list[rank];
      if (file === undefined) continue;
      hasItem = true;
      if (seen.has(file)) continue;
      seen.add(file);
      out.push(file);
    }
    if (!hasItem) break;
  }
  return out;
}

function boundedMaxParsedFiles(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return MAX_PARSED_FILES;
  return Math.min(MAX_PARSED_FILES, Math.max(0, Math.floor(value)));
}

function boundedReadConcurrency(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return REPAIR_READ_CONCURRENCY;
  return Math.min(REPAIR_READ_CONCURRENCY, Math.max(1, Math.floor(value)));
}

/**
 * Read one reserved, deduplicated candidate corpus. Reservation happens by
 * slicing the complete deterministic order before any worker starts;
 * {@link mapBounded} then claims one reserved index synchronously before
 * awaiting its read, so neither concurrency nor delayed completion can exceed
 * the hard cap.
 */
async function readCandidateCorpus(
  cwd: string,
  orderedPaths: readonly string[],
  opts: Pick<RepairProposalOptions, "maxParsedFiles" | "readConcurrency" | "readFile">,
): Promise<CandidateCorpus> {
  const reserved = orderedPaths.slice(0, boundedMaxParsedFiles(opts.maxParsedFiles));
  const read = opts.readFile ?? readProjectFile;
  const files = new Map<string, ProjectFile>();
  await mapBounded(reserved, boundedReadConcurrency(opts.readConcurrency), async (path) => {
    try {
      files.set(path, await read(cwd, path));
    } catch {
      // A single unreadable candidate is the same as a failed search for
      // this proposal; keep the rest of the page's corpus useful.
    }
  });
  return { files, symbols: new Map() };
}

function resolveCorpusSymbol(
  corpus: CandidateCorpus,
  file: string,
  source: string,
  lang: LangId,
  symbol: string,
): Promise<ResolvedSymbol | null> {
  const key = `${file}\0${lang}\0${symbol}`;
  let resolved = corpus.symbols.get(key);
  if (!resolved) {
    resolved = defaultSymbolResolver(source, lang, symbol).catch(() => null);
    corpus.symbols.set(key, resolved);
  }
  return resolved;
}

async function proposeForSymbol(
  ref: Extract<Reference, { kind: "symbol" }>,
  /** The placed generation sha, or null where git must not read its history. */
  sha: string | null,
  cwd: string,
  renames: Map<string, string>,
  projectFiles: string[],
  git: GitPort,
  corpus: CandidateCorpus,
): Promise<RepairCandidate[]> {
  // What was originally cited, as hashes. Prefer the captured ones; for
  // pre-capture pages, recover the original declaration from git.
  let bodyHash = ref.body_hash ?? null;
  let sigHash = ref.signature_hash ?? null;
  if (!bodyHash) {
    const lang = langForPath(ref.path);
    const blob = lang && sha ? await git.showFileAtSha(cwd, sha, ref.path) : null;
    const original = blob?.ok ? blob.value : null;
    if (original && lang) {
      const resolved = await defaultSymbolResolver(original, lang, ref.symbol).catch(
        () => null,
      );
      if (resolved && !resolved.ambiguous) {
        bodyHash = contentHash(resolved.text);
        sigHash = contentHash(resolved.signature);
      }
    }
  }

  const renamedTarget = renames.get(toPosixPath(ref.path));
  const bare = ref.symbol.includes(".")
    ? ref.symbol.slice(ref.symbol.lastIndexOf(".") + 1)
    : ref.symbol;

  const candidates: RepairCandidate[] = [];
  const files = symbolCandidateFiles(ref, projectFiles, renamedTarget);

  for (const file of files) {
    if (candidates.length >= MAX_CANDIDATES * 3) break;
    const read = corpus.files.get(file);
    if (!read) continue;
    if (read.kind !== "ok" || !read.text.includes(bare)) continue;
    const lang = langForPath(file);
    if (!lang) continue;
    const resolved = await resolveCorpusSymbol(
      corpus,
      file,
      read.text,
      lang,
      ref.symbol,
    );
    if (!resolved || resolved.ambiguous) continue;

    const viaRename = file === renamedTarget;
    let confidence: RepairConfidence;
    let reason: string;
    if (bodyHash && contentHash(resolved.text) === bodyHash) {
      confidence = "exact";
      reason = viaRename
        ? "File was renamed; the cited declaration moved with it, content identical."
        : "Declaration found with content identical to what was cited.";
    } else if (sigHash && contentHash(resolved.signature) === sigHash) {
      confidence = "signature";
      reason = viaRename
        ? "File was renamed; the declaration's signature is intact but its body changed."
        : "Declaration found with the cited signature; its body has changed.";
    } else {
      confidence = "name";
      reason = viaRename
        ? "File was renamed; a declaration with this name exists there but its content differs."
        : "A declaration with this name exists here; its content differs from what was cited.";
    }
    candidates.push({
      ref: {
        kind: "symbol",
        path: file,
        symbol: ref.symbol,
        ...(bodyHash ? { body_hash: bodyHash } : {}),
        ...(sigHash ? { signature_hash: sigHash } : {}),
      },
      confidence,
      reason,
    });
    // An exact match in the rename target is as good as it gets.
    if (confidence === "exact" && viaRename) break;
  }

  return candidates
    .sort(
      (a, b) => CONFIDENCE_RANK[a.confidence] - CONFIDENCE_RANK[b.confidence],
    )
    .slice(0, MAX_CANDIDATES);
}

/**
 * Find `needle` (split into lines) inside `haystack`, comparing lines with
 * trailing-CR stripped so a CRLF↔LF change doesn't hide a verbatim match.
 * Returns the 1-based start line, or null.
 */
function findLineBlock(haystack: string, needle: string[]): number | null {
  const clean = (s: string) => s.replace(/\r$/, "");
  const hay = haystack.split("\n").map(clean);
  const ned = needle.map(clean);
  if (ned.length === 0 || ned.length > hay.length) return null;
  outer: for (let i = 0; i + ned.length <= hay.length; i++) {
    for (let j = 0; j < ned.length; j++) {
      if (hay[i + j] !== ned[j]) continue outer;
    }
    return i + 1;
  }
  return null;
}

async function proposeForLines(
  ref: Extract<Reference, { kind: "lines" }>,
  /** The placed generation sha, or null where git must not read its history. */
  sha: string | null,
  cwd: string,
  renames: Map<string, string>,
  projectFiles: string[],
  git: GitPort,
  corpus: CandidateCorpus,
): Promise<RepairCandidate[]> {
  const blob = sha ? await git.showFileAtSha(cwd, sha, ref.path) : null;
  const original = blob?.ok ? blob.value : null;
  if (!original) return [];
  const cited = sliceLines(original, ref.lines);
  if (cited === null) return [];
  const citedLines = cited.split("\n");
  const bodyHash = ref.body_hash ?? contentHash(cited);

  // Same file first, then the rename target, then files sharing the basename.
  const oldPosix = toPosixPath(ref.path);
  const searchSet = linesCandidateFiles(ref, projectFiles, renames);

  const candidates: RepairCandidate[] = [];
  for (const file of searchSet) {
    if (candidates.length >= MAX_CANDIDATES) break;
    const read = corpus.files.get(file);
    if (!read) continue;
    if (read.kind !== "ok") continue;
    const start = findLineBlock(read.text, citedLines);
    if (start === null) continue;
    const sameFile = file === oldPosix;
    candidates.push({
      ref: {
        kind: "lines",
        path: file,
        lines: [start, start + citedLines.length - 1],
        body_hash: bodyHash,
      },
      confidence: "exact",
      reason: sameFile
        ? `Cited lines found unchanged at ${start}–${start + citedLines.length - 1}.`
        : `Cited lines found unchanged in ${file} at ${start}–${start + citedLines.length - 1}.`,
    });
  }
  return candidates;
}

function proposeForFile(
  ref: Extract<Reference, { kind: "file" }>,
  renames: Map<string, string>,
): RepairCandidate[] {
  const renamedTarget = renames.get(toPosixPath(ref.path));
  if (!renamedTarget) return [];
  return [
    {
      ref: { kind: "file", path: renamedTarget },
      confidence: "rename",
      reason: `Git reports the file was renamed to ${renamedTarget}.`,
    },
  ];
}

/**
 * Propose repairs for every broken reference of a page. Returns null when the
 * page doesn't exist or has no parseable frontmatter (nothing to repair
 * against). References that aren't broken are skipped — Stale is the
 * Regenerate flow's job, not ours, and a Checkout-behind one is Unknown.
 */
export async function proposeRepairsForPage(
  slug: string,
  target: WikiTarget,
  opts?: RepairProposalOptions,
): Promise<PageRepairs | null> {
  const { cwd, wikiDir } = target;
  const git = opts?.git ?? systemGit;
  const page = await loadWikiPage(slug, wikiDir);
  if (!page?.frontmatter) return null;

  const placement = opts?.placement ?? (await openEvidencePlacement(target, { git }));
  const report = await checkPageDrift(page.frontmatter, { cwd, placement }, { git });
  const broken = report.refs
    .map((r, refIndex) => ({ ...r, refIndex }))
    .filter((r) => r.status === "broken");
  if (broken.length === 0) return { slug, repairs: [] };

  // The generation sha, not the Freshness anchor, so ranking reads the code
  // the citations were first written against. It reaches git only as the full
  // sha placement found, and only where historical blobs can be read without
  // a lazy fetch.
  const stored = page.frontmatter.generated_at_sha;
  const generated = placement.facts.history.blobs ? (await placement.place([stored])).get(stored) : undefined;
  const sha = generated ? placedSha(generated) : null;

  // No usable baseline degrades each hint to its empty shape — rename hints
  // just don't apply, and the file listing falls back to nothing.
  const [renames, projectFiles] = await Promise.all([
    sha
      ? git.renamedFilesSince(cwd, sha).then((m) => (m.ok ? m.value : new Map<string, string>()))
      : Promise.resolve(new Map<string, string>()),
    git.listFiles(cwd, { untracked: true }).then((f) => (f.ok ? f.value : [])),
  ]);

  const rankedCandidates = broken.map(({ ref }) => {
    if (ref.kind === "symbol") {
      return symbolCandidateFiles(ref, projectFiles, renames.get(toPosixPath(ref.path)));
    }
    if (ref.kind === "lines") {
      return linesCandidateFiles(ref, projectFiles, renames);
    }
    return [];
  });
  const corpus = await readCandidateCorpus(
    cwd,
    roundRobinUnique(rankedCandidates),
    opts ?? {},
  );

  const repairs: RefRepair[] = [];
  for (const r of broken) {
    let candidates: RepairCandidate[] = [];
    try {
      if (r.ref.kind === "symbol") {
        candidates = await proposeForSymbol(
          r.ref,
          sha,
          cwd,
          renames,
          projectFiles,
          git,
          corpus,
        );
      } else if (r.ref.kind === "lines") {
        candidates = await proposeForLines(
          r.ref,
          sha,
          cwd,
          renames,
          projectFiles,
          git,
          corpus,
        );
      } else {
        candidates = proposeForFile(r.ref, renames);
      }
    } catch {
      // A failed search proposes nothing rather than failing the page.
    }
    repairs.push({
      refIndex: r.refIndex,
      ref: r.ref,
      reason: r.reason,
      candidates,
    });
  }
  return { slug, repairs };
}
