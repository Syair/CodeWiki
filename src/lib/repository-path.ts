/**
 * Canonical repository-relative paths at the authoring boundary.
 *
 * A Reference path is persisted, indexed, and later compared with Git's
 * changed-file set, so spelling is data rather than presentation. This seam
 * accepts `/` and `\\` separators, removes redundant `.` segments, rejects
 * absolute paths and every `..` segment, then resolves case variants against
 * the repository's own file spelling. A case-insensitive key with more than
 * one repository spelling is ambiguous and is rejected rather than guessed.
 *
 * Git's visible listing includes tracked and untracked-but-not-ignored files.
 * Those untracked files remain valid citation targets: Direct authoring has
 * always resolved the working tree, not only committed files. If a file is
 * ignored (or Git is unavailable), the working tree's directory entries supply
 * its canonical spelling; case collisions are rejected. Missing relative paths
 * are normalized and passed through for generated Pages, whose existing
 * best-effort capture reports the later Broken state.
 */

import { readdir, realpath } from "node:fs/promises";
import { isAbsolute, join, normalize, resolve } from "node:path";
import { systemGit, type GitPort } from "@/lib/git";
import { splitPage, joinPage } from "@/lib/drift/frontmatter";
import { containsPath, toPosixPath } from "@/lib/util/path";

/** A lexical path after repository-relative normalization. */
export function normalizeRepositoryPath(path: string): string | null {
  if (path.includes("\0")) return null;
  const slashed = toPosixPath(path).trim();
  if (slashed.startsWith("/") || /^[A-Za-z]:/.test(slashed)) return null;
  const segments = slashed.split("/").filter((segment) => segment !== "" && segment !== ".");
  if (segments.length === 0 || segments.includes("..")) return null;
  return segments.join("/");
}

export type RepositoryPathResult =
  | { ok: true; path: string }
  | { ok: false; error: string };

export type RepositoryPathResolver = (
  path: string,
) => Promise<RepositoryPathResult>;

function folded(path: string): string {
  return path.toLocaleLowerCase("en-US");
}

type FilesystemSpelling =
  | { kind: "found"; path: string }
  | { kind: "unavailable" }
  | { kind: "ambiguous"; error: string }
  | { kind: "error"; error: string };

async function sameFilesystemTarget(
  cwd: string,
  left: string,
  right: string,
): Promise<boolean> {
  try {
    const [leftReal, rightReal] = await Promise.all([
      realpath(resolve(cwd, left)),
      realpath(resolve(cwd, right)),
    ]);
    return leftReal === rightReal;
  } catch {
    return false;
  }
}

/**
 * Recover the spelling of an existing path when Git cannot see it (for
 * example, a gitignored file or a Git-less working tree). Directory entries
 * are compared case-insensitively at each segment instead of trusting the
 * host's lookup behavior: this works on both case-sensitive and
 * case-insensitive filesystems and lets us reject a real case collision.
 */
async function filesystemSpelling(
  cwd: string,
  path: string,
  rawPath: string,
): Promise<FilesystemSpelling> {
  let current = resolve(cwd);
  const canonicalSegments: string[] = [];

  for (const segment of path.split("/")) {
    let entries;
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") {
        return { kind: "unavailable" };
      }
      return {
        kind: "error",
        error:
          `Cannot determine the canonical spelling of path "${rawPath}" ` +
          `(${code ?? "filesystem error"}).`,
      };
    }

    const matches = entries
      .map((entry) => entry.name)
      .filter((name) => folded(name) === folded(segment));
    if (matches.length === 0) return { kind: "unavailable" };
    if (matches.length > 1) {
      const variants = matches
        .map((name) => [...canonicalSegments, name].join("/"))
        .sort();
      return {
        kind: "ambiguous",
        error:
          `Path "${rawPath}" is ambiguous — filesystem case-insensitive matches: ${variants.join(", ")}.`,
      };
    }

    canonicalSegments.push(matches[0]);
    current = join(current, matches[0]);
  }

  return { kind: "found", path: canonicalSegments.join("/") };
}

/** Build one memoized resolver so a page with many citations lists Git once. */
export async function createRepositoryPathResolver(
  cwd: string,
  git: GitPort = systemGit,
): Promise<RepositoryPathResolver> {
  const [tracked, visible] = await Promise.all([
    git.listFiles(cwd),
    git.listFiles(cwd, { untracked: true }),
  ]);

  const byFolded = new Map<string, Set<string>>();
  for (const raw of [...(tracked ?? []), ...(visible ?? [])]) {
    const path = normalizeRepositoryPath(raw);
    if (!path) continue;
    const key = folded(path);
    const variants = byFolded.get(key) ?? new Set<string>();
    variants.add(path);
    byFolded.set(key, variants);
  }

  const filesystemCache = new Map<string, FilesystemSpelling>();

  return async (rawPath: string): Promise<RepositoryPathResult> => {
    const path = normalizeRepositoryPath(rawPath);
    if (!path) {
      return {
        ok: false,
        error:
          `Path "${rawPath}" is unsafe — use a repository-relative path without absolute or traversal segments.`,
      };
    }

    let fs = filesystemCache.get(path);
    if (!fs) {
      fs = await filesystemSpelling(cwd, path, rawPath);
      filesystemCache.set(path, fs);
    }
    if (fs.kind === "ambiguous" || fs.kind === "error") {
      return { ok: false, error: fs.error };
    }

    const variants = byFolded.get(folded(path));
    if (variants && variants.size > 1) {
      return {
        ok: false,
        error:
          `Path "${rawPath}" is ambiguous — case-insensitive repository matches: ${[...variants].sort().join(", ")}.`,
      };
    }
    if (variants?.size === 1) {
      const trackedPath = [...variants][0];
      // A Git-visible spelling and an existing filesystem spelling that
      // disagree under the case-folded key indicate two distinct files on a
      // case-sensitive host (one tracked, one ignored). Persisting either
      // spelling would make reads and routing disagree, so reject the alias.
      if (
        fs.kind === "found" &&
        fs.path !== trackedPath &&
        !(await sameFilesystemTarget(cwd, fs.path, trackedPath))
      ) {
        return {
          ok: false,
          error:
            `Path "${rawPath}" is ambiguous — Git resolves to "${trackedPath}" ` +
            `but the working tree contains "${fs.path}".`,
        };
      }
      return { ok: true, path: trackedPath };
    }

    if (fs.kind === "found") return { ok: true, path: fs.path };

    // A visible listing is unavailable for ignored files, missing generated
    // references, and Git-less test/working trees. Preserve the existing read
    // contract by retaining the normalized spelling; strict Direct validation
    // or best-effort generation performs the actual file read afterward.
    return { ok: true, path };
  };
}

type PathCarrier = { path?: unknown };

/** Canonicalize a list of frontmatter References or Capabilities in place. */
async function canonicalizePathCarriers(
  carriers: unknown[],
  resolvePath: RepositoryPathResolver,
): Promise<string[]> {
  const errors: string[] = [];
  for (const carrier of carriers) {
    if (!carrier || typeof carrier !== "object") continue;
    const item = carrier as PathCarrier;
    if (typeof item.path !== "string") continue;
    const resolved = await resolvePath(item.path);
    if (!resolved.ok) {
      errors.push(resolved.error);
    } else {
      item.path = resolved.path;
    }
  }
  return errors;
}

/** Mask fenced and inline code while preserving offsets for tag rewriting. */
function maskCode(source: string): string {
  const chars = [...source];
  let inFence = false;
  let lineStart = true;
  let inlineWidth = 0;
  for (let i = 0; i < source.length; i++) {
    const char = source[i];
    if (lineStart && !inlineWidth) {
      // Whitespace before the fence must not cross a line boundary: `\s*`
      // would let a blank line match a fence further down, and the masking
      // below (which stops at this line's `\n`) then makes no progress —
      // the scan pins to the blank line and the event loop never returns.
      const fence = /^[ \t]*```/.exec(source.slice(i));
      if (fence) {
        inFence = !inFence;
        const end = source.indexOf("\n", i);
        const stop = end === -1 ? source.length : end;
        for (let j = i; j < stop; j++) chars[j] = " ";
        i = stop - 1;
        lineStart = end !== -1;
        continue;
      }
    }
    if (inFence) {
      if (char !== "\n") chars[i] = " ";
      lineStart = char === "\n";
      continue;
    }
    if (char === "\n") {
      lineStart = true;
      continue;
    }
    lineStart = false;
    if (inlineWidth > 0) {
      if (char === "`") {
        let width = 1;
        while (source[i + width] === "`") width++;
        if (width === inlineWidth) {
          for (let j = i; j < i + width; j++) chars[j] = " ";
          i += width - 1;
          inlineWidth = 0;
          continue;
        }
      }
      chars[i] = char === "\n" ? "\n" : " ";
      continue;
    }
    if (char === "`") {
      let width = 1;
      while (source[i + width] === "`") width++;
      inlineWidth = width;
      for (let j = i; j < i + width; j++) chars[j] = " ";
      i += width - 1;
    }
  }
  return chars.join("");
}

/** Canonicalize string-literal `path=` values on body Citation tags. */
export async function canonicalizeCitationBody(
  body: string,
  resolvePath: RepositoryPathResolver,
): Promise<{ ok: true; body: string } | { ok: false; errors: string[] }> {
  const masked = maskCode(body);
  const tagPattern = /<Citation\b([\s\S]*?)\/?>/g;
  const replacements: { start: number; end: number; value: string }[] = [];
  const errors: string[] = [];
  for (const match of masked.matchAll(tagPattern)) {
    const full = match[0];
    const offset = match.index ?? 0;
    const attrs = body.slice(offset, offset + full.length);
    const pathMatch = /((?:^|\s)path\s*=\s*)(["'])([^"']*)(\2)/.exec(attrs);
    if (!pathMatch) continue;
    const resolved = await resolvePath(pathMatch[3]);
    if (!resolved.ok) {
      errors.push(resolved.error);
      continue;
    }
    const valueStart = offset + pathMatch.index + pathMatch[1].length + 1;
    replacements.push({
      start: valueStart,
      end: valueStart + pathMatch[3].length,
      value: resolved.path,
    });
  }
  if (errors.length > 0) return { ok: false, errors };
  let canonical = body;
  for (const replacement of replacements.reverse()) {
    canonical =
      canonical.slice(0, replacement.start) +
      replacement.value +
      canonical.slice(replacement.end);
  }
  return { ok: true, body: canonical };
}

/** Canonicalize frontmatter References/Capabilities and body Citations. */
export async function canonicalizePageReferences(
  source: string,
  resolvePath: RepositoryPathResolver,
): Promise<{ ok: true; source: string } | { ok: false; errors: string[] }> {
  const page = splitPage(source);
  if (!page) return { ok: true, source };
  const errors = [
    ...(await canonicalizePathCarriers(
      Array.isArray(page.data.references) ? page.data.references : [],
      resolvePath,
    )),
    ...(await canonicalizePathCarriers(
      Array.isArray(page.data.capabilities) ? page.data.capabilities : [],
      resolvePath,
    )),
  ];
  const body = await canonicalizeCitationBody(page.body, resolvePath);
  if (!body.ok) {
    errors.push(...body.errors);
    return { ok: false, errors: [...new Set(errors)] };
  }
  if (errors.length > 0) return { ok: false, errors: [...new Set(errors)] };
  return { ok: true, source: joinPage(page.data, body.body) };
}

/* ------------------------------------------------------------------------ */
/* Containment                                                               */
/* ------------------------------------------------------------------------ */

/**
 * Which lexical rule a caller applies before any I/O.
 *
 * - `repository` runs the full authoring-boundary normalization
 *   ({@link normalizeRepositoryPath}): separators folded, `.` segments
 *   removed, and every absolute or `..`-bearing path rejected outright. Drift
 *   capture and check read frontmatter paths this way.
 * - `relative` rejects only absolute paths and NUL, then lets `resolve()`
 *   collapse the rest — so an interior `..` that stays inside the root is
 *   admitted. The Source window seam has always accepted those, and the
 *   containment check below is what makes that safe.
 */
export type ContainedLexicalPolicy = "repository" | "relative";

export type ContainedPathOptions = {
  lexical: ContainedLexicalPolicy;
  /** When present, an extension outside the set fails before any I/O. */
  allowedExtensions?: ReadonlySet<string>;
  /** Precomputed real path of `root`, hoisted by high-volume scanners. */
  realRoot?: string;
};

export type ContainedPathResult =
  | { ok: true; path: string; real: string; ext: string }
  /** Failed the lexical rule before any path resolution or I/O. */
  | { ok: false; reason: "not-relative" }
  /** Resolved (or canonicalized) to somewhere outside the root. */
  | { ok: false; reason: "escapes-root" }
  | { ok: false; reason: "extension-not-allowed"; ext: string }
  | { ok: false; reason: "io-error"; error: NodeJS.ErrnoException };

/** Lowercased extension including the dot, or `""` when there is none. */
function extensionOf(path: string): string {
  const dot = path.lastIndexOf(".");
  return dot === -1 ? "" : path.slice(dot).toLowerCase();
}

/**
 * The containment gate three seams had each written out: a lexical rule, then
 * a resolved-path prefix check, then a realpath check on *both* sides.
 *
 * All three parts are load-bearing. `resolve()` does not follow links, so the
 * lexical check alone would let a symlink or a Windows junction inside the
 * scanned codebase read its target outside it; and the root must be
 * canonicalized too, because a `cwd` that is itself reached through a link
 * would otherwise never match its own children. The canonical path is
 * returned so the caller opens *that* — leaving no link for a post-check swap
 * to redirect (the check-to-use gap).
 *
 * I/O failures are returned rather than mapped: each caller has its own domain
 * vocabulary for a missing, unreadable, or non-directory path, and one of them
 * deliberately rethrows what it does not recognize.
 */
export async function resolveContainedPath(
  cwd: string,
  relPath: string,
  opts: ContainedPathOptions,
): Promise<ContainedPathResult> {
  let lexical: string;
  if (opts.lexical === "repository") {
    const normalized = normalizeRepositoryPath(relPath);
    if (!normalized) return { ok: false, reason: "not-relative" };
    lexical = normalized;
  } else {
    if (isAbsolute(relPath) || relPath.includes("\0")) {
      return { ok: false, reason: "not-relative" };
    }
    lexical = normalize(relPath);
  }

  const ext = extensionOf(relPath);
  if (opts.allowedExtensions && !opts.allowedExtensions.has(ext)) {
    return { ok: false, reason: "extension-not-allowed", ext };
  }

  // `cwd` may arrive un-normalized (e.g. CODEWIKI_TARGET set with forward
  // slashes on Windows), while `resolve()` always emits the OS-native
  // separator — comparing against the raw `cwd` would then never match.
  const root = resolve(cwd);
  const abs = resolve(root, lexical);
  // Both sides of each gate come from one resolver, so they share a spelling
  // and are compared exactly: folding could only widen the gate.
  if (!containsPath(root, abs, { foldCase: false })) {
    return { ok: false, reason: "escapes-root" };
  }

  try {
    const [realRoot, real] = await Promise.all([
      opts.realRoot === undefined ? realpath(root) : opts.realRoot,
      realpath(abs),
    ]);
    if (!containsPath(realRoot, real, { foldCase: false })) {
      return { ok: false, reason: "escapes-root" };
    }
    return { ok: true, path: lexical, real, ext };
  } catch (err) {
    return { ok: false, reason: "io-error", error: err as NodeJS.ErrnoException };
  }
}
