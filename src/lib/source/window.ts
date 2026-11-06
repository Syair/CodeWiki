/**
 * The Source window seam (CONTEXT.md): the bounded slice of *current* source a
 * Reference opens onto. Transport-neutral — raw line text + 1-based
 * coordinates, no HTML; Shiki and the reverse-index `citedBy` are adapter
 * compositions (`/api/source`, the Live endpoint's `get_source`).
 *
 * The safety invariants live behind this seam and no adapter can skip them:
 * containment inside `cwd` (lexically before any filesystem access, then
 * re-checked against the *real* path so a link cannot escape), the source
 * extension allowlist (checked before read), and the byte-then-line caps.
 * Failures are the five domain codes below — adapters map them onto their
 * transport (HTTP status, MCP isError). Any other errno throws: not a domain
 * outcome, the adapter's generic 500 path.
 *
 * Windowing precedence: an explicit `lines` range wins and the symbol is not
 * resolved at all; else a named symbol anchors a fixed window (5 lines above
 * the resolved line, SYMBOL_WINDOW/2 below); else — including when the symbol
 * doesn't resolve — the whole (capped) file. Truncation is never silent:
 * `truncated` covers any cut, `byteCapped` distinguishes "the file's tail is
 * unreachable" from "windowed, pageable via lines=N-M".
 *
 * The request is deliberately flat and structural: every `Reference` from
 * `@/lib/wiki/schema` is assignable as-is (its extra `kind`/hash props ride
 * along harmlessly), and wire adapters assemble {path, symbol, lines} from
 * their params without fabricating a discriminant.
 *
 * Static imports are Node built-ins plus `@/lib/drift/treesitter` (itself
 * Next- and React-free, wasm lazily loaded inside) and `@/lib/repository-path`
 * (which owns the shared containment gate), per the expand-service discipline,
 * so the Live endpoint's bundle can consume this module.
 */

import { createReadStream } from "node:fs";
import { open, readFile, realpath, type FileHandle } from "node:fs/promises";
import { resolve } from "node:path";
import { resolveContainedPath } from "@/lib/repository-path";
import { toPosixPath } from "@/lib/util/path";
import { StringDecoder } from "node:string_decoder";
import { locateSymbolLine } from "@/lib/drift/fallback-locate";
import type { FailureOutcome } from "@/lib/outcome";

/** Byte cap applied to the raw text before line-splitting. Not configurable. */
export const MAX_BYTES = 200_000;
/** Hard cap on returned lines, applied after windowing. Not configurable. */
export const MAX_LINES = 600;
/** Total extent of a symbol-anchored window: 5 above, ⌊60/2⌋ = 30 below. */
export const SYMBOL_WINDOW = 60;
/** Symbols longer than this are declined (degrade to whole-file), not errors. */
export const MAX_SYMBOL_LENGTH = 256;
/** Characters {@link scanSourceFile} keeps of each matching line; the rest is never retained. */
export const SCAN_LINE_CHARS = 500;

/**
 * The extensions a Source window may open, each with the highlighter language
 * the reader renders it in (a Shiki id; absent renders plain text). One table,
 * so an extension the window opens cannot silently lose its highlighting.
 * Informational export — not config.
 */
export const SOURCE_EXTENSIONS: Readonly<Record<string, { highlight?: string }>> = {
  ".ts": { highlight: "typescript" },
  ".tsx": { highlight: "tsx" },
  ".js": { highlight: "javascript" },
  ".jsx": { highlight: "jsx" },
  ".mjs": { highlight: "javascript" },
  ".cjs": { highlight: "javascript" },
  ".py": { highlight: "python" },
  ".rs": { highlight: "rust" },
  ".go": { highlight: "go" },
  ".java": { highlight: "java" },
  ".kt": { highlight: "kotlin" },
  ".rb": { highlight: "ruby" },
  ".php": { highlight: "php" },
  ".cs": { highlight: "csharp" },
  ".swift": { highlight: "swift" },
  ".md": { highlight: "markdown" },
  ".mdx": { highlight: "mdx" },
  ".json": { highlight: "json" },
  ".yaml": { highlight: "yaml" },
  ".yml": { highlight: "yaml" },
  ".toml": { highlight: "toml" },
  ".prisma": { highlight: "prisma" },
  ".sql": { highlight: "sql" },
  ".css": { highlight: "css" },
  ".scss": { highlight: "scss" },
  ".html": { highlight: "html" },
  ".sh": { highlight: "shellscript" },
};

/** Extensions a Source window may open: the keys of {@link SOURCE_EXTENSIONS}. */
export const ALLOWED_SOURCE_EXTENSIONS: ReadonlySet<string> = new Set(Object.keys(SOURCE_EXTENSIONS));

/**
 * A request to open a Source window. Flat so a `Reference` is assignable
 * directly; wire adapters build the same shape from query/tool params.
 */
export type SourceWindowRequest = {
  /** Project-relative path (native or POSIX separators). */
  path: string;
  /** Symbol to anchor on. Ignored when `lines` is present. */
  symbol?: string;
  /** Explicit 1-based inclusive range — wins over `symbol`. Clamped, never an error. */
  lines?: readonly [number, number];
};

export type SourceWindowOptions = {
  /**
   * The WikiTarget's source root — the containment boundary. Required: the
   * module never guesses the root it is guarding.
   */
  cwd: string;
  /**
   * Test seam for windowing math. Defaults to tree-sitter's locateSymbolLine
   * (regex fallback inside). Receives the *uncapped* raw text.
   */
  locateSymbol?: (
    body: string,
    path: string,
    symbol: string,
  ) => Promise<number | null>;
};

/** Transport-neutral result: raw line text + coordinates. No HTML — ever. */
export type SourceWindow = {
  /** Request path normalized to POSIX separators — a valid routing-map byFile key. */
  path: string;
  /** Lowercased extension including the dot (".tsx") — adapters key highlighting off this. */
  ext: string;
  symbol: string | null;
  /** 1-based line the symbol resolved to; null with `lines`, whole-file, or a miss. */
  symbolLine: number | null;
  /** 1-based inclusive window bounds within the (byte-capped) file. */
  startLine: number;
  endLine: number;
  /** Line count of the byte-capped text — an undercount iff `byteCapped`. */
  totalLines: number;
  /** Raw text of lines startLine..endLine, "\n"-joined. */
  body: string;
  /** True whenever the caller is not seeing the whole current file. Never silent. */
  truncated: boolean;
  /** True specifically when the byte cap dropped the file's tail — unlike a
   *  windowed view, the cut content is not reachable via lines=N-M. */
  byteCapped: boolean;
};

export type SourceWindowErrorCode =
  | "not-found" // ENOENT / ENOTDIR
  | "is-directory" // EISDIR
  | "not-readable" // EACCES / EPERM
  | "extension-not-allowed"
  // Absolute path, NUL byte, or a path resolving outside cwd — "resolving"
  // counting symlinks/junctions, not only the lexical form.
  | "escapes-root";

/**
 * Each refusal's outcome class (`@/lib/outcome`), which a transport reports
 * it by. Exhaustive, so a new code fails the build here.
 */
export function sourceWindowOutcome(code: SourceWindowErrorCode): FailureOutcome {
  switch (code) {
    case "not-found":
      return "not-found";
    case "not-readable":
      return "forbidden";
    case "is-directory":
    case "extension-not-allowed":
    case "escapes-root":
      return "bad-request";
    default: {
      const unhandled: never = code;
      throw new Error(`Unclassified Source window refusal: ${String(unhandled)}`);
    }
  }
}

export type OpenSourceWindowResult =
  | { ok: true; window: SourceWindow }
  | { ok: false; code: SourceWindowErrorCode; message: string };

/**
 * The gated read every Source window is built on: one containment-checked,
 * byte-capped file read with its single line split. `raw` is the uncapped
 * text (symbol location runs over it); `lines` is the capped text split once
 * — the only lines any window or scan can ever surface.
 */
export type CappedSourceFile = {
  /** Lowercased extension including the dot (".tsx"). */
  ext: string;
  /** Full raw text, uncapped. */
  raw: string;
  /** The byte-capped text split on "\n" — array index + 1 is the 1-based line. */
  lines: string[];
  byteCapped: boolean;
};

export type ReadCappedSourceFileResult =
  | { ok: true; file: CappedSourceFile }
  | { ok: false; code: SourceWindowErrorCode; message: string };

export type ReadCappedSourceFileOptions = {
  /** The WikiTarget's source root — the containment boundary. */
  cwd: string;
  /**
   * Precomputed {@link resolveRealRoot} of the same `cwd`. The root's real
   * path is invariant across a scan, so high-volume callers hoist it instead
   * of paying one `realpath` per file. Any other value would move the
   * containment boundary — never compute it any other way.
   */
  realRoot?: string;
};

export type SourceScanMatch = { line: number; text: string };

export type SourceScanOptions = ReadCappedSourceFileOptions & {
  /** Literal query. Newline-containing queries never match a line. */
  query: string;
  caseSensitive?: boolean;
  /** Number of matches to retain; scanning continues after this cap. */
  maxMatches: number;
};

export type SourceScanResult =
  | { ok: true; matches: SourceScanMatch[]; found: number }
  | { ok: false; code: SourceWindowErrorCode; message: string };

/**
 * The hoistable half of containment part 3: the canonical form of the root a
 * scan is contained in. Pairs `resolve` + `realpath` exactly as the per-file
 * check does, so a hoisted value compares equal to an unhoisted one.
 */
export function resolveRealRoot(cwd: string): Promise<string> {
  return realpath(resolve(cwd));
}

/**
 * The "N-M" range grammar shared by wire adapters (HTTP `?lines=`, MCP args).
 * Anything malformed is `undefined` — degrading to whole-file, exactly the
 * HTTP route's historical behavior.
 */
export function parseLineRange(
  s: string | null | undefined,
): [number, number] | undefined {
  if (!s) return undefined;
  const m = /^(\d+)-(\d+)$/.exec(s);
  return m ? [parseInt(m[1], 10), parseInt(m[2], 10)] : undefined;
}

function fail(
  code: SourceWindowErrorCode,
  message: string,
): { ok: false; code: SourceWindowErrorCode; message: string } {
  return { ok: false, code, message };
}

/**
 * The seam's one errno → domain-code rule, applied identically wherever the
 * filesystem answers: path resolution, the whole-file read, and the streaming
 * scan. Anything unrecognized is rethrown — not a domain outcome, the
 * adapter's generic 500 path.
 */
function failForErrno(err: unknown): never | ReturnType<typeof fail> {
  const code = (err as NodeJS.ErrnoException).code;
  if (code === "ENOENT" || code === "ENOTDIR") return fail("not-found", "File not found");
  if (code === "EISDIR") return fail("is-directory", "Path is a directory");
  if (code === "EACCES" || code === "EPERM") return fail("not-readable", "File is not readable");
  throw err;
}

type ResolvedSourcePath =
  | { ok: true; ext: string; path: string }
  | { ok: false; code: SourceWindowErrorCode; message: string };

/**
 * Perform the source seam's containment checks without reading bytes. The
 * lexical rule here is deliberately the looser one: an interior `..` that
 * resolves back inside the root has always been accepted at this seam (drift's
 * frontmatter reads use the strict authoring rule instead), and the resolved +
 * realpath checks are what make that safe.
 */
async function resolveSourcePath(
  path: string,
  opts: ReadCappedSourceFileOptions,
): Promise<ResolvedSourcePath> {
  const contained = await resolveContainedPath(opts.cwd, path, {
    lexical: "relative",
    allowedExtensions: ALLOWED_SOURCE_EXTENSIONS,
    realRoot: opts.realRoot,
  });
  if (contained.ok) return { ok: true, ext: contained.ext, path: contained.real };
  if (contained.reason === "extension-not-allowed") {
    return fail("extension-not-allowed", `Extension not allowed: ${contained.ext}`);
  }
  if (contained.reason === "not-relative") {
    return fail("escapes-root", "Path must be project-relative");
  }
  if (contained.reason === "escapes-root") {
    return fail("escapes-root", "Path escapes the project root");
  }
  return failForErrno(contained.error);
}

/**
 * One gated read of one file: the unskippable checks, then the capped text
 * split exactly once. This is the seam's single copy of the safety invariants
 * — `openSourceWindow` windows over it. High-volume scanners use
 * {@link scanSourceFile} instead, preserving the same containment gate while
 * streaming beyond this window's byte cap.
 */
export async function readCappedSourceFile(
  path: string,
  opts: ReadCappedSourceFileOptions,
): Promise<ReadCappedSourceFileResult> {
  const resolved = await resolveSourcePath(path, opts);
  if (!resolved.ok) return resolved;
  let raw: string;
  try {
    raw = await readFile(resolved.path, "utf8");
  } catch (err) {
    return failForErrno(err);
  }

  const byteCapped = raw.length > MAX_BYTES;
  const lines = (byteCapped ? raw.slice(0, MAX_BYTES) : raw).split("\n");
  return { ok: true, file: { ext: resolved.ext, raw, lines, byteCapped } };
}

export type ReadSourceTextResult =
  | { ok: true; text: string }
  /** Larger than `maxBytes`, so never loaded: stream it with {@link scanSourceFile}. */
  | { ok: true; text: null; bytes: number }
  | { ok: false; code: SourceWindowErrorCode; message: string };

/**
 * One gated whole-file read for a high-volume caller that needs the text
 * itself (to parse it), not a window. The containment gate is
 * {@link readCappedSourceFile}'s; the size is then taken from the open handle,
 * so a file past `maxBytes` costs one `fstat`, never its bytes, and a
 * non-regular file (a FIFO swapped in for a tracked path) is never read.
 */
export async function readSourceText(
  path: string,
  opts: ReadCappedSourceFileOptions & { maxBytes: number },
): Promise<ReadSourceTextResult> {
  const resolved = await resolveSourcePath(path, opts);
  if (!resolved.ok) return resolved;
  let handle: FileHandle | undefined;
  try {
    handle = await open(resolved.path, "r");
    const stats = await handle.stat();
    if (stats.isDirectory()) return fail("is-directory", "Path is a directory");
    if (!stats.isFile()) return fail("not-readable", "File is not readable");
    if (stats.size > opts.maxBytes) return { ok: true, text: null, bytes: stats.size };
    return { ok: true, text: await handle.readFile("utf8") };
  } catch (err) {
    return failForErrno(err);
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/**
 * Stream one source file line-by-line with bounded memory. The first
 * {@link SCAN_LINE_CHARS} characters are retained for each result, while a
 * rolling query-sized tail detects literals split across stream chunks
 * without retaining a long line.
 */
export async function scanSourceFile(
  path: string,
  opts: SourceScanOptions,
): Promise<SourceScanResult> {
  const resolved = await resolveSourcePath(path, opts);
  if (!resolved.ok) return resolved;

  const caseSensitive = opts.caseSensitive === true;
  const needle = caseSensitive ? opts.query : opts.query.toLowerCase();
  const tailSize = Math.max(0, needle.length - 1);
  const maxMatches = Math.max(0, opts.maxMatches);
  const matches: SourceScanMatch[] = [];
  let found = 0;
  let line = 1;
  let text = "";
  let tail = "";
  let matched = false;

  const finishLine = (): void => {
    if (matched) {
      found = Math.min(maxMatches + 1, found + 1);
      if (matches.length < maxMatches) matches.push({ line, text });
    }
    line += 1;
    text = "";
    tail = "";
    matched = false;
  };

  const feed = (chunk: string): void => {
    let start = 0;
    while (start < chunk.length) {
      const newline = chunk.indexOf("\n", start);
      const end = newline === -1 ? chunk.length : newline;
      const segment = chunk.slice(start, end);
      if (text.length < SCAN_LINE_CHARS) text += segment.slice(0, SCAN_LINE_CHARS - text.length);
      if (!matched && needle.length > 0) {
        const normalized = caseSensitive ? segment : segment.toLowerCase();
        const candidate = tail + normalized;
        if (candidate.includes(needle)) matched = true;
        tail = tailSize === 0 ? "" : candidate.slice(-tailSize);
      }
      if (newline === -1) return;
      finishLine();
      start = newline + 1;
    }
  };

  const decoder = new StringDecoder("utf8");
  try {
    const stream = createReadStream(resolved.path);
    for await (const chunk of stream) feed(decoder.write(chunk as Buffer));
    feed(decoder.end());
    // A trailing newline already finalized its line; an empty final line could
    // never match a non-empty query, so avoid manufacturing an extra result.
    if (text.length > 0 || tail.length > 0 || matched) finishLine();
  } catch (err) {
    return failForErrno(err);
  }
  return { ok: true, matches, found };
}

/** Open a Source window. Windowing math over one {@link readCappedSourceFile}. */
export async function openSourceWindow(
  req: SourceWindowRequest,
  opts: SourceWindowOptions,
): Promise<OpenSourceWindowResult> {
  const locate = opts.locateSymbol ?? locateSymbolLine;

  const read = await readCappedSourceFile(req.path, { cwd: opts.cwd });
  if (!read.ok) return read;
  const { ext, raw, lines: allLines, byteCapped } = read.file;
  const totalLines = allLines.length;

  let startLine = 1;
  let endLine = totalLines;
  let symbolLine: number | null = null;

  if (req.lines) {
    startLine = Math.max(1, req.lines[0]);
    endLine = Math.min(totalLines, req.lines[1]);
  } else if (req.symbol && req.symbol.length <= MAX_SYMBOL_LENGTH) {
    // Symbol location runs over the full raw text; the window is then clamped
    // to the byte-capped line array. A miss is degradation, not an error.
    symbolLine = await locate(raw, req.path, req.symbol);
    if (symbolLine !== null) {
      startLine = Math.max(1, symbolLine - 5);
      endLine = Math.min(totalLines, symbolLine + Math.floor(SYMBOL_WINDOW / 2));
    }
  }

  if (endLine - startLine + 1 > MAX_LINES) {
    endLine = startLine + MAX_LINES - 1;
  }

  const body = allLines.slice(startLine - 1, endLine).join("\n");
  const truncated = byteCapped || endLine < totalLines || startLine > 1;

  return {
    ok: true,
    window: {
      path: toPosixPath(req.path),
      ext,
      symbol: req.symbol ?? null,
      symbolLine,
      startLine,
      endLine,
      totalLines,
      body,
      truncated,
      byteCapped,
    },
  };
}
