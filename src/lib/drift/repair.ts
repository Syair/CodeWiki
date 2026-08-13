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
 */

import { systemGit, type GitPort } from "@/lib/git";
import { ReferenceSchema, type Reference } from "@/lib/wiki/schema";
import { readPage } from "@/lib/wiki/read";
import { writePage } from "@/lib/wiki/write";
import { withExpandLock } from "@/lib/wiki/expand-lock";
import { writeRoutingMap } from "@/lib/wiki/routing-map";
import { splitPage, joinPage } from "./frontmatter";
import { checkPageDrift } from "./check";
import { contentHash } from "./hash";
import { langForPath, defaultSymbolResolver } from "./treesitter";
import { readProjectFile, sliceLines } from "./read-source";

export type RepairConfidence = "exact" | "signature" | "rename" | "name";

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
/** Hard cap on files we run tree-sitter over per broken symbol. */
const MAX_PARSED_FILES = 500;

function posix(p: string): string {
  return p.replace(/\\/g, "/");
}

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
  const oldPosix = posix(brokenPath);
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

async function proposeForSymbol(
  ref: Extract<Reference, { kind: "symbol" }>,
  sha: string,
  cwd: string,
  renames: Map<string, string>,
  projectFiles: string[],
  git: GitPort,
): Promise<RepairCandidate[]> {
  // What was originally cited, as hashes. Prefer the captured ones; for
  // pre-capture pages, recover the original declaration from git.
  let bodyHash = ref.body_hash ?? null;
  let sigHash = ref.signature_hash ?? null;
  if (!bodyHash) {
    const lang = langForPath(ref.path);
    const original = lang ? await git.showFileAtSha(cwd, sha, ref.path) : null;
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

  const renamedTarget = renames.get(posix(ref.path));
  const bare = ref.symbol.includes(".")
    ? ref.symbol.slice(ref.symbol.lastIndexOf(".") + 1)
    : ref.symbol;

  const candidates: RepairCandidate[] = [];
  let parsed = 0;
  const files = rankFiles(
    projectFiles.filter(
      (f) => langForPath(f) !== null && f !== posix(ref.path),
    ),
    ref.path,
    renamedTarget,
  );

  for (const file of files) {
    if (parsed >= MAX_PARSED_FILES || candidates.length >= MAX_CANDIDATES * 3) {
      break;
    }
    const read = await readProjectFile(cwd, file);
    if (read.kind !== "ok" || !read.text.includes(bare)) continue;
    const lang = langForPath(file);
    if (!lang) continue;
    parsed++;
    const resolved = await defaultSymbolResolver(read.text, lang, ref.symbol).catch(
      () => null,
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
  sha: string,
  cwd: string,
  renames: Map<string, string>,
  projectFiles: string[],
  git: GitPort,
): Promise<RepairCandidate[]> {
  const original = await git.showFileAtSha(cwd, sha, ref.path);
  if (!original) return [];
  const cited = sliceLines(original, ref.lines);
  if (cited === null) return [];
  const citedLines = cited.split("\n");
  const bodyHash = ref.body_hash ?? contentHash(cited);

  // Same file first, then the rename target, then files sharing the basename.
  const oldPosix = posix(ref.path);
  const base = oldPosix.slice(oldPosix.lastIndexOf("/") + 1);
  const renamedTarget = renames.get(oldPosix);
  const searchSet = [
    oldPosix,
    ...(renamedTarget ? [renamedTarget] : []),
    ...projectFiles.filter(
      (f) =>
        f !== oldPosix &&
        f !== renamedTarget &&
        (f.endsWith(`/${base}`) || f === base),
    ),
  ];

  const candidates: RepairCandidate[] = [];
  for (const file of searchSet) {
    if (candidates.length >= MAX_CANDIDATES) break;
    const read = await readProjectFile(cwd, file);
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
  const renamedTarget = renames.get(posix(ref.path));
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
 * Regenerate flow's job, not ours.
 */
export async function proposeRepairsForPage(
  slug: string,
  cwd: string,
  wikiDir: string,
  opts?: { git?: GitPort },
): Promise<PageRepairs | null> {
  const git = opts?.git ?? systemGit;
  const raw = await readPage(slug, wikiDir);
  const page = raw ? splitPage(raw.source) : null;
  if (!page) return null;

  const report = await checkPageDrift(page.frontmatter, cwd, undefined, { git });
  const sha = page.frontmatter.generated_at_sha;
  const broken = report.refs
    .map((r, refIndex) => ({ ...r, refIndex }))
    .filter((r) => r.status === "broken");
  if (broken.length === 0) return { slug, repairs: [] };

  // No usable baseline degrades each hint to its empty shape — rename hints
  // just don't apply, and the file listing falls back to nothing.
  const [renames, projectFiles] = await Promise.all([
    git.renamedFilesSince(cwd, sha).then((m) => m ?? new Map<string, string>()),
    git.listFiles(cwd, { untracked: true }).then((f) => f ?? []),
  ]);

  const repairs: RefRepair[] = [];
  for (const r of broken) {
    let candidates: RepairCandidate[] = [];
    try {
      if (r.ref.kind === "symbol") {
        candidates = await proposeForSymbol(r.ref, sha, cwd, renames, projectFiles, git);
      } else if (r.ref.kind === "lines") {
        candidates = await proposeForLines(r.ref, sha, cwd, renames, projectFiles, git);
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

/** Anchor-identity comparison — hashes deliberately excluded. */
function sameAnchor(a: Reference, b: Reference): boolean {
  if (a.kind !== b.kind || posix(a.path) !== posix(b.path)) return false;
  if (a.kind === "symbol" && b.kind === "symbol") return a.symbol === b.symbol;
  if (a.kind === "lines" && b.kind === "lines") {
    return a.lines[0] === b.lines[0] && a.lines[1] === b.lines[1];
  }
  return true;
}

/** Drop all proposal/wire evidence before resolving the replacement. */
function anchorOnly(ref: Reference): Reference {
  switch (ref.kind) {
    case "symbol":
      return { kind: "symbol", path: ref.path, symbol: ref.symbol };
    case "lines":
      return { kind: "lines", path: ref.path, lines: ref.lines };
    case "file":
      return { kind: "file", path: ref.path };
  }
}

/** Carry only evidence already persisted on the matched original anchor. */
function carryPersistedEvidence(anchor: Reference, persisted: Reference): Reference {
  if (anchor.kind !== persisted.kind) return anchor;
  if (anchor.kind === "symbol" && persisted.kind === "symbol") {
    return {
      ...anchor,
      ...(persisted.body_hash !== undefined ? { body_hash: persisted.body_hash } : {}),
      ...(persisted.signature_hash !== undefined
        ? { signature_hash: persisted.signature_hash }
        : {}),
    };
  }
  if (persisted.body_hash !== undefined) {
    return { ...anchor, body_hash: persisted.body_hash };
  }
  return anchor;
}

export type ApplyRepairResult =
  | { kind: "ok" }
  | { kind: "busy"; message: string }
  | { kind: "not-found"; message: string }
  | { kind: "mismatch"; message: string }
  | { kind: "invalid"; message: string };

/**
 * Replace one reference's anchor in a page's frontmatter and rewrite the page
 * atomically. `original` must still match what's on disk at `refIndex` — the
 * page may have been regenerated since the proposal was made.
 *
 * Mutates the raw frontmatter object (not the validated twin) so keys outside
 * the schema survive, mirroring how capture writes hashes.
 *
 * Unlike ordinary page writes, a repair may be safely retried by its human
 * caller. It therefore uses the strict lock rather than `withWikiWrite`'s
 * busy-lock fallback: proceeding unlocked would put the proposal check before
 * a concurrent write and permit this stale repair to overwrite it.
 */
export async function applyRepair(
  slug: string,
  refIndex: number,
  original: Reference,
  replacement: Reference,
  wikiDir: string,
  opts: { lockWaitMs?: number } = {},
): Promise<ApplyRepairResult> {
  const parsed = ReferenceSchema.safeParse(replacement);
  if (!parsed.success) {
    return { kind: "invalid", message: "Replacement is not a valid Reference." };
  }

  const locked = await withExpandLock<ApplyRepairResult>(
    wikiDir,
    async () => {
      // The page must be captured only after the lock is held. A proposal may
      // have waited behind refresh/generation, so any pre-lock read is stale by
      // definition and cannot safely authorize an overwrite.
      const raw = await readPage(slug, wikiDir);
      const page = raw ? splitPage(raw.source) : null;
      if (!page) {
        return {
          kind: "not-found",
          message: `Page "${slug}" not found or unparseable.`,
        };
      }

      const refs = page.frontmatter.references;
      if (refIndex < 0 || refIndex >= refs.length) {
        return { kind: "mismatch", message: "Reference index is out of range." };
      }
      if (!sameAnchor(refs[refIndex], original)) {
        return {
          kind: "mismatch",
          message: "The page changed since this repair was proposed — re-check drift.",
        };
      }

      const rawRefs = page.data.references as Record<string, unknown>[];
      const target = rawRefs[refIndex];
      for (const key of [
        "kind",
        "path",
        "symbol",
        "lines",
        "body_hash",
        "signature_hash",
      ]) {
        delete target[key];
      }
      const trustedReplacement = carryPersistedEvidence(
        anchorOnly(parsed.data),
        refs[refIndex],
      );
      Object.assign(target, trustedReplacement);

      await writePage(slug, joinPage(page.data, page.body), {
        wikiDir,
        overwrite: true,
      });
      // A repair changes the materialized byFile/bySymbol indexes. Await the
      // rebuild so `ok` means both the source page and its routing contract
      // have been published under the same lock.
      await writeRoutingMap(wikiDir);
      return { kind: "ok" };
    },
    { waitMs: opts.lockWaitMs },
  );

  return locked.ok
    ? locked.value
    : { kind: "busy", message: "The wiki is busy — retry the repair." };
}
