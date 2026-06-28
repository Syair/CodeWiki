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
 * A repair re-points the anchor; it never re-stamps hashes. The original
 * body_hash travels to the replacement, so after applying, the normal drift
 * check reports the truth: identical content → fresh; changed content →
 * stale, where the ordinary Regenerate flow takes over.
 */

import { exec as execCb } from "node:child_process";
import { promisify } from "node:util";
import { ReferenceSchema, type Reference } from "@/lib/wiki/schema";
import { readPage } from "@/lib/wiki/read";
import { writePage } from "@/lib/wiki/write";
import { splitPage, joinPage } from "./frontmatter";
import { checkPageDrift } from "./check";
import { contentHash } from "./hash";
import { langForPath, defaultSymbolResolver } from "./treesitter";
import { readProjectFile, sliceLines } from "./read-source";

const exec = promisify(execCb);

export type RepairConfidence = "exact" | "signature" | "rename" | "name";

export type RepairCandidate = {
  /** Proposed replacement Reference, original hashes preserved. */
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
// timeout: a hung git must not pin the request — every call site catches
// and degrades to its no-git-baseline path.
const EXEC_OPTS = { maxBuffer: 50 * 1024 * 1024, timeout: 30_000 };

function posix(p: string): string {
  return p.replace(/\\/g, "/");
}

/** Tracked + untracked-but-not-ignored files, posix-relative to the root. */
async function listProjectFiles(cwd: string): Promise<string[]> {
  try {
    const { stdout } = await exec(
      "git ls-files --cached --others --exclude-standard",
      { cwd, ...EXEC_OPTS },
    );
    return stdout
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

/** old-path → new-path renames between `sha` and the working tree. */
async function renamesSince(
  sha: string,
  cwd: string,
): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  try {
    const { stdout } = await exec(
      `git diff --name-status --find-renames ${sha}`,
      { cwd, ...EXEC_OPTS },
    );
    for (const line of stdout.split("\n")) {
      const m = /^R\d*\t([^\t]+)\t(.+)$/.exec(line.trim());
      if (m) map.set(posix(m[1]), posix(m[2]));
    }
  } catch {
    // No usable git baseline — rename hints just don't apply.
  }
  return map;
}

/** File contents as of `sha`, or null when git can't produce them. */
async function fileAtSha(
  sha: string,
  path: string,
  cwd: string,
): Promise<string | null> {
  try {
    const { stdout } = await exec(`git show ${sha}:"${posix(path)}"`, {
      cwd,
      ...EXEC_OPTS,
    });
    return stdout;
  } catch {
    return null;
  }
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
): Promise<RepairCandidate[]> {
  // What was originally cited, as hashes. Prefer the captured ones; for
  // pre-capture pages, recover the original declaration from git.
  let bodyHash = ref.body_hash ?? null;
  let sigHash = ref.signature_hash ?? null;
  if (!bodyHash) {
    const lang = langForPath(ref.path);
    const original = lang ? await fileAtSha(sha, ref.path, cwd) : null;
    if (original && lang) {
      const resolved = await defaultSymbolResolver(original, lang, ref.symbol).catch(
        () => null,
      );
      if (resolved) {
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
    if (!resolved) continue;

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
): Promise<RepairCandidate[]> {
  const original = await fileAtSha(sha, ref.path, cwd);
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
): Promise<PageRepairs | null> {
  const raw = await readPage(slug, wikiDir);
  const page = raw ? splitPage(raw.source) : null;
  if (!page) return null;

  const report = await checkPageDrift(page.frontmatter, cwd);
  const sha = page.frontmatter.generated_at_sha;
  const broken = report.refs
    .map((r, refIndex) => ({ ...r, refIndex }))
    .filter((r) => r.status === "broken");
  if (broken.length === 0) return { slug, repairs: [] };

  const [renames, projectFiles] = await Promise.all([
    renamesSince(sha, cwd),
    listProjectFiles(cwd),
  ]);

  const repairs: RefRepair[] = [];
  for (const r of broken) {
    let candidates: RepairCandidate[] = [];
    try {
      if (r.ref.kind === "symbol") {
        candidates = await proposeForSymbol(r.ref, sha, cwd, renames, projectFiles);
      } else if (r.ref.kind === "lines") {
        candidates = await proposeForLines(r.ref, sha, cwd, renames, projectFiles);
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

export type ApplyRepairResult =
  | { kind: "ok" }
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
 */
export async function applyRepair(
  slug: string,
  refIndex: number,
  original: Reference,
  replacement: Reference,
  wikiDir: string,
): Promise<ApplyRepairResult> {
  const parsed = ReferenceSchema.safeParse(replacement);
  if (!parsed.success) {
    return { kind: "invalid", message: "Replacement is not a valid Reference." };
  }

  const raw = await readPage(slug, wikiDir);
  const page = raw ? splitPage(raw.source) : null;
  if (!page) {
    return { kind: "not-found", message: `Page "${slug}" not found or unparseable.` };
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
  for (const key of ["kind", "path", "symbol", "lines", "body_hash", "signature_hash"]) {
    delete target[key];
  }
  Object.assign(target, parsed.data);

  await writePage(slug, joinPage(page.data, page.body), { wikiDir, overwrite: true });
  return { kind: "ok" };
}
