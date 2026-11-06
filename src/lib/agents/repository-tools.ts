import { realpath, stat } from "node:fs/promises";
import { extname, relative, resolve } from "node:path";
import type { GitPort } from "@/lib/git";
import type { AgentToolObservation, AgentToolOutcome } from "./agent";
import { systemGit } from "@/lib/git";
import {
  ALLOWED_SOURCE_EXTENSIONS,
  MAX_LINES,
  openSourceWindow,
  readSourceText,
  scanSourceFile,
  resolveRealRoot,
} from "@/lib/source/window";
import { normalizeRepositoryPath, resolveContainedPath } from "@/lib/repository-path";
import { mapBounded } from "@/lib/util/async";
import {
  SYMBOL_ERRORS,
  SYMBOL_TOOL_DEFINITIONS,
  SYMBOL_TOOL_NAMES,
  findReferences,
  findSymbol,
  readSymbol,
  type SymbolToolContext,
} from "./symbol-tools";
import type { AgentToolDefinition } from "./agent";
import { containsPath, toPosixPath } from "@/lib/util/path";

export { normalizeRepositoryPath } from "@/lib/repository-path";

const MAX_LIST_RESULTS = 500;
const MAX_SEARCH_FILES = 500;
const MAX_SEARCH_RESULTS = 100;
/**
 * search_text read fan-out. DeepSeek blocks on every tool result
 * (deepseek.ts executes calls serially), so a serial 500-file scan sat on the
 * invocation's critical path; bounded like wiki-pages' READ_CONCURRENCY so a
 * full universe cannot EMFILE.
 */
const SEARCH_CONCURRENCY = 16;
// Exported so the benchmark fingerprint (COD-205) records the real budgets
// rather than a copy that drifts out of step with them.
export const MAX_TOOL_RESULT_CHARS = 80_000;
export const MAX_INVOCATION_TOOL_CHARS = 1_000_000;

/**
 * The error texts these tools answer with, each mapped to the bounded outcome
 * a trace records (COD-209). One table, so a reworded message cannot silently
 * turn a rejected path into a generic error in every trace after it.
 */
const TOOL_ERRORS = {
  arguments: "Tool arguments must be a JSON object.",
  query: "query must contain 1 to 500 characters.",
  path: "Path is not in this invocation's repository file universe.",
  paths: "One or more paths are outside this invocation's file universe.",
  output: "Tool result exceeded the per-call output limit. Narrow the request.",
  universe:
    "git could not list this repository's files, so this invocation has no file universe to read from. Finish from the evidence already collected.",
  budget:
    "Repository tool budget exhausted for this invocation. Finish from the evidence already collected.",
} as const;

/** Followed by the requested name, so it is matched as a prefix. */
const UNKNOWN_TOOL_ERROR = "Unknown repository tool:";

const OUTCOME_OF_ERROR = new Map<string, AgentToolOutcome>([
  [TOOL_ERRORS.arguments, "invalid-arguments"],
  [TOOL_ERRORS.query, "invalid-arguments"],
  [TOOL_ERRORS.path, "rejected"],
  [TOOL_ERRORS.paths, "rejected"],
  [TOOL_ERRORS.output, "output-limit"],
  [TOOL_ERRORS.budget, "budget-exhausted"],
  [SYMBOL_ERRORS.symbol, "invalid-arguments"],
  [SYMBOL_ERRORS.notFound, "not-found"],
  [SYMBOL_ERRORS.incomplete, "incomplete"],
  [SYMBOL_ERRORS.notInFile, "not-found"],
  [SYMBOL_ERRORS.unsupported, "unsupported"],
  [SYMBOL_ERRORS.oversized, "unsupported"],
  [SYMBOL_ERRORS.unanalyzable, "unsupported"],
]);

/**
 * Which repository tools an invocation declares (COD-211). `baseline` is the
 * frozen COD-205 set; `symbols` adds the symbol-aware tools. A benchmark
 * selects one per treatment, and nothing else about the Agent changes.
 */
export type RepositoryToolSetId = "baseline" | "symbols";

/** The native runtime's baseline tools (ADR-0042/0066), whichever provider drives them. */
export const BASELINE_REPOSITORY_TOOLS = [
  {
    type: "function",
    function: {
      name: "list_files",
      description:
        "List tracked, non-ignored, text/source files in the repository. Use a plain substring query to narrow results.",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "Optional case-insensitive path substring." },
          limit: { type: "integer", minimum: 1, maximum: MAX_LIST_RESULTS },
        },
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "search_text",
      description:
        "Search tracked repository text for a literal string. Optionally restrict the search to exact project-relative paths returned by list_files.",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "Literal text to find." },
          paths: {
            type: "array",
            items: { type: "string" },
            description: "Optional exact project-relative paths.",
          },
          case_sensitive: { type: "boolean" },
          limit: { type: "integer", minimum: 1, maximum: MAX_SEARCH_RESULTS },
        },
        required: ["query"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "read_file",
      description:
        "Read a bounded window from one tracked repository file. Paths must come from list_files. Line numbers are 1-based and inclusive.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string" },
          start_line: { type: "integer", minimum: 1 },
          end_line: { type: "integer", minimum: 1 },
        },
        required: ["path"],
        additionalProperties: false,
      },
    },
  },
] as const;

/** The baseline tools plus the symbol-aware ones (COD-211). */
export const SYMBOL_REPOSITORY_TOOLS: readonly AgentToolDefinition[] = [
  ...BASELINE_REPOSITORY_TOOLS,
  ...SYMBOL_TOOL_DEFINITIONS,
];


type ToolArgs = Record<string, unknown>;

export type RepositoryToolExecutor = {
  execute(name: string, rawArguments: string): Promise<string>;
};

function objectArgs(rawArguments: string): ToolArgs | null {
  try {
    const parsed = JSON.parse(rawArguments) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as ToolArgs)
      : null;
  } catch {
    return null;
  }
}

function integer(value: unknown, fallback: number, max: number): number {
  return typeof value === "number" && Number.isInteger(value)
    ? Math.max(1, Math.min(max, value))
    : fallback;
}

function result(value: unknown): string {
  const json = JSON.stringify(value);
  if (json.length <= MAX_TOOL_RESULT_CHARS) return json;
  return JSON.stringify({
    ok: false,
    error: TOOL_ERRORS.output,
  });
}

function searchable(path: string): boolean {
  return ALLOWED_SOURCE_EXTENSIONS.has(extname(path).toLowerCase());
}

/** True when `file` is `entry` itself or lives under `entry` as a directory. */
function inScope(file: string, entry: string): boolean {
  return file === entry || file.startsWith(`${entry}/`);
}

type CanonicalScopeRoot = {
  lexical: string;
  canonical: string;
  directory: boolean;
};

/**
 * Resolve scoped roots once, dropping every root that cannot be proven to be
 * an existing path inside the repository. A lexical allowlist is not enough:
 * a tracked `safe/link.ts` can point at `other/secret.ts` while still passing
 * the old prefix check.
 */
async function canonicalScopeRoots(
  cwd: string,
  entries: readonly string[],
): Promise<{ root: string; entries: CanonicalScopeRoot[] }> {
  let root: string;
  try {
    root = await resolveRealRoot(cwd);
  } catch {
    return { root: "", entries: [] };
  }

  const resolved = await Promise.all(
    entries.map(async (lexical): Promise<CanonicalScopeRoot | null> => {
      try {
        // The same containment gate the source seam applies, against the
        // already-canonical root — a scope root reached through a link that
        // leaves the repository is not a scope root.
        const contained = await resolveContainedPath(cwd, lexical, {
          lexical: "relative",
          realRoot: root,
        });
        if (!contained.ok) return null;
        const metadata = await stat(contained.real);
        return { lexical, canonical: contained.real, directory: metadata.isDirectory() };
      } catch {
        // Missing, malformed, inaccessible, or escaping scope roots fail
        // closed rather than broadening the scoped universe.
        return null;
      }
    }),
  );
  return { root, entries: resolved.filter((entry): entry is CanonicalScopeRoot => entry !== null) };
}

function canonicalInScope(path: string, root: CanonicalScopeRoot): boolean {
  if (!root.directory) return path === root.canonical;
  // Both sides are realpaths, so they share one spelling: compared exactly.
  return containsPath(root.canonical, path, { foldCase: false });
}

/**
 * @param scope Optional `scoped`-policy allowlist (COD-105 / ADR-0043) of
 * project-relative files or directories. When present, the file universe is
 * the tracked files inside it; entries that fail normalization are dropped,
 * so a malformed allowlist shrinks the universe (fails closed) rather than
 * widening it. Omitted ⇒ the full tracked universe (ADR-0042 behavior).
 */
export function createRepositoryToolExecutor(
  cwd: string,
  git: GitPort = systemGit,
  scope?: readonly string[],
  /** `symbols` also serves the symbol-aware tools; `baseline` answers them as unknown. */
  toolSet: RepositoryToolSetId = "baseline",
): RepositoryToolExecutor {
  let toolChars = 0;
  const scopeEntries = scope
    ?.map(normalizeRepositoryPath)
    .filter((entry): entry is string => entry !== null);
  const scopedRootsPromise = scopeEntries
    ? canonicalScopeRoots(cwd, scopeEntries)
    : null;

  /**
   * Return a canonical, repository-relative read path when scoped. Passing
   * this physical path into the source seam (rather than re-opening the
   * lexical symlink) closes the check-to-use gap: a symlink swap can only
   * remove the already-resolved file, never redirect the read outside scope.
   */
  const canonicalScopedPath = async (path: string): Promise<string | null> => {
    if (!scopedRootsPromise) return path;
    const roots = await scopedRootsPromise;
    if (!roots.entries.some((entry) => inScope(path, entry.lexical))) return null;
    let canonical: string;
    try {
      canonical = await realpath(resolve(cwd, path));
    } catch {
      return null;
    }
    const allowed = roots.entries.some(
      (entry) => inScope(path, entry.lexical) && canonicalInScope(canonical, entry),
    );
    if (!allowed) return null;
    const relativePath = toPosixPath(relative(roots.root, canonical));
    return relativePath && relativePath !== "." ? relativePath : null;
  };

  // A listing git could not give is no universe at all, never an empty one:
  // read as empty, the model would conclude the repository holds nothing.
  const filesPromise = git.listFiles(cwd).then(async (listed): Promise<string[] | null> => {
    if (!listed.ok) return null;
    const universe = [...new Set(listed.value.filter(searchable))].sort();
    if (!scopedRootsPromise) return universe;
    const scoped = await mapBounded(universe, SEARCH_CONCURRENCY, (file) =>
      canonicalScopedPath(file),
    );
    return universe.filter((_, index) => scoped[index] !== null);
  });

  const bounded = (value: unknown): string => {
    const encoded = result(value);
    if (toolChars + encoded.length > MAX_INVOCATION_TOOL_CHARS) {
      return result({
        ok: false,
        error: TOOL_ERRORS.budget,
      });
    }
    toolChars += encoded.length;
    return encoded;
  };

  return {
    async execute(name, rawArguments) {
      const args = objectArgs(rawArguments);
      if (!args) return bounded({ ok: false, error: TOOL_ERRORS.arguments });
      const files = await filesPromise;
      if (files === null) return bounded({ ok: false, error: TOOL_ERRORS.universe });
      const allowed = new Set(files);

      if (name === "list_files") {
        const query = typeof args.query === "string" ? args.query.toLowerCase() : "";
        const limit = integer(args.limit, 200, MAX_LIST_RESULTS);
        const matches = query
          ? files.filter((path) => path.toLowerCase().includes(query))
          : files;
        return bounded({
          ok: true,
          files: matches.slice(0, limit),
          total: matches.length,
          truncated: matches.length > limit,
        });
      }

      if (name === "read_file") {
        const path =
          typeof args.path === "string" ? normalizeRepositoryPath(args.path) : null;
        if (path === null || !allowed.has(path)) {
          return bounded({ ok: false, error: TOOL_ERRORS.path });
        }
        const readPath = await canonicalScopedPath(path);
        if (readPath === null) {
          return bounded({ ok: false, error: TOOL_ERRORS.path });
        }
        const start = integer(args.start_line, 1, Number.MAX_SAFE_INTEGER);
        const requestedEnd = integer(args.end_line, start + MAX_LINES - 1, Number.MAX_SAFE_INTEGER);
        const end = Math.max(start, Math.min(requestedEnd, start + MAX_LINES - 1));
        const opened = await openSourceWindow(
          {
            path: readPath,
            ...(args.start_line !== undefined || args.end_line !== undefined
              ? { lines: [start, end] as const }
              : {}),
          },
          { cwd },
        );
        if (opened.ok && readPath !== path) {
          return bounded({
            ...opened,
            window: { ...opened.window, path },
          });
        }
        return bounded(opened);
      }

      if (name === "search_text") {
        const query = typeof args.query === "string" ? args.query : "";
        if (!query || query.length > 500) {
          return bounded({ ok: false, error: TOOL_ERRORS.query });
        }
        const caseSensitive = args.case_sensitive === true;
        const limit = integer(args.limit, 50, MAX_SEARCH_RESULTS);
        const requestedPaths = Array.isArray(args.paths)
          ? args.paths
              .filter((path): path is string => typeof path === "string")
              .map(normalizeRepositoryPath)
          : null;
        if (requestedPaths?.some((path) => path === null || !allowed.has(path))) {
          return bounded({ ok: false, error: TOOL_ERRORS.paths });
        }
        const requested = (requestedPaths as string[] | null) ?? files;
        const candidates = requested.slice(0, MAX_SEARCH_FILES);
        const omittedCandidates = requested.length > candidates.length;

        // The containment root's real path is invariant across the scan, so
        // resolve it once (the filesPromise hoist idiom) instead of once per
        // candidate. On failure fall back to per-file resolution inside
        // scanSourceFile, which maps the errno exactly as before.
        const realRoot = await resolveRealRoot(cwd).catch(() => undefined);

        // Scan every candidate, even after the response limit is reached, so
        // response truncation and scan completeness remain independent. Reads
        // fan out; per-file results retain serial candidate order.
        let filesSearched = 0;
        let filesFailed = 0;
        const perFile = await mapBounded(candidates, SEARCH_CONCURRENCY, async (path) => {
          const scanPath = await canonicalScopedPath(path);
          if (scanPath === null) {
            filesFailed += 1;
            return undefined;
          }
          const scanned = await scanSourceFile(scanPath, {
            cwd,
            realRoot,
            query,
            caseSensitive,
            maxMatches: limit,
          });
          if (!scanned.ok) {
            filesFailed += 1;
            return undefined;
          }
          filesSearched += 1;
          return {
            matches: scanned.matches.map((match) => ({ path, ...match })),
            found: scanned.found,
          };
        });

        const matches: { path: string; line: number; text: string }[] = [];
        let totalMatches = 0;
        for (const result of perFile) {
          if (!result) continue;
          totalMatches = Math.min(limit + 1, totalMatches + result.found);
          if (matches.length < limit) {
            matches.push(...result.matches.slice(0, limit - matches.length));
          }
        }
        const responseTruncated = totalMatches > limit;
        const scanComplete = !omittedCandidates && filesFailed === 0;

        return bounded({
          ok: true,
          matches,
          filesSearched,
          filesAvailable: files.length,
          filesFailed,
          responseTruncated,
          scanComplete,
          truncated: responseTruncated || !scanComplete,
        });
      }

      if (toolSet === "symbols" && SYMBOL_TOOL_NAMES.has(name)) {
        const realRoot = await resolveRealRoot(cwd).catch(() => undefined);
        // The same two gates read_file applies: the scoped allowlist's
        // canonical path, then the source seam's containment check.
        const gatedPath = async (path: string): Promise<string | null> =>
          allowed.has(path) ? canonicalScopedPath(path) : null;
        // A symbol call reads thousands of files. An errno the seam does not
        // map (ELOOP from a link cycle) makes that one file unreadable, which
        // the answer reports as an incomplete scan, rather than ending the
        // Agent's whole invocation.
        const context: SymbolToolContext = {
          files,
          allowed,
          pathError: TOOL_ERRORS.path,
          readSource: async (path, maxBytes) => {
            const readPath = await gatedPath(path);
            if (readPath === null) return null;
            const read = await readSourceText(readPath, { cwd, realRoot, maxBytes }).catch(() => null);
            if (!read?.ok) return null;
            return read.text ?? { oversized: true };
          },
          scanSource: async (path, query, maxMatches) => {
            const scanPath = await gatedPath(path);
            if (scanPath === null) return null;
            const scanned = await scanSourceFile(scanPath, {
              cwd,
              realRoot,
              query,
              caseSensitive: true,
              maxMatches,
            }).catch(() => null);
            return scanned?.ok ? { matches: scanned.matches, found: scanned.found } : null;
          },
        };
        const answer =
          name === "find_symbol"
            ? await findSymbol(context, args, normalizeRepositoryPath)
            : name === "read_symbol"
              ? await readSymbol(context, args, normalizeRepositoryPath)
              : await findReferences(context, args, normalizeRepositoryPath);
        return bounded(answer);
      }

      return bounded({ ok: false, error: `${UNKNOWN_TOOL_ERROR} ${name}` });
    },
  };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/**
 * The bounded trace record of any tool result that follows the `{ ok, … }`
 * convention (COD-209): its outcome and whether it called itself truncated.
 * The fallback for an injected toolset with no `observe` of its own.
 */
export function observeToolResult(content: string): AgentToolObservation {
  let parsed: Record<string, unknown> | null;
  try {
    parsed = asRecord(JSON.parse(content));
  } catch {
    return { outcome: "error" };
  }
  if (!parsed) return { outcome: "error" };
  if (parsed.ok !== true) {
    const error = typeof parsed.error === "string" ? parsed.error : null;
    if (error?.startsWith(UNKNOWN_TOOL_ERROR)) return { outcome: "unknown-tool" };
    return { outcome: (error && OUTCOME_OF_ERROR.get(error)) || "error" };
  }
  return parsed.truncated === true ? { outcome: "ok", truncated: true } : { outcome: "ok" };
}

/**
 * The trace record of one repository tool call (COD-209).
 *
 * Read from the result, never the arguments: a `read_file` path is recorded
 * only as the tool resolved it inside the invocation's file universe, so a
 * path the model invented, or one outside its scope, never reaches a trace.
 * Search queries and matched text are not recorded at all.
 */
export function observeRepositoryToolCall(name: string, content: string): AgentToolObservation {
  const base = observeToolResult(content);
  if (base.outcome !== "ok") return base;
  const parsed = asRecord(JSON.parse(content)) as Record<string, unknown>;
  // read_symbol answers in read_file's window shape, so both count as reads.
  if (name === "read_file" || name === "read_symbol") {
    const window = asRecord(parsed.window);
    const path = typeof window?.path === "string" ? window.path : null;
    const start = window?.startLine;
    const end = window?.endLine;
    if (path === null || typeof start !== "number" || typeof end !== "number") return base;
    return {
      ...base,
      ...(window?.truncated === true ? { truncated: true } : {}),
      read: [{ path, lines: [start, end] }],
    };
  }
  if (name === "list_files" && Array.isArray(parsed.files)) {
    return { ...base, items: parsed.files.length };
  }
  if (name === "search_text" && Array.isArray(parsed.matches)) {
    return { ...base, items: parsed.matches.length };
  }
  if (name === "find_symbol" && Array.isArray(parsed.symbols)) {
    return { ...base, items: parsed.symbols.length };
  }
  if (name === "find_references" && Array.isArray(parsed.references)) {
    return { ...base, items: parsed.references.length };
  }
  return base;
}

/**
 * One repository tool set as a value: the definitions an invocation declares,
 * the executor that answers exactly those, and how a result reads in a trace.
 * Built from one id, so the declared tools and the served ones cannot
 * disagree (a declared tool answering "Unknown repository tool").
 */
export type RepositoryToolSet = {
  readonly id: RepositoryToolSetId;
  readonly definitions: readonly AgentToolDefinition[];
  /** The executor, under a `scoped` allowlist (ADR-0043) when one is given. */
  createExecutor(cwd: string, scope?: readonly string[]): RepositoryToolExecutor;
  observe(name: string, content: string): AgentToolObservation;
};

export function repositoryToolSet(
  id: RepositoryToolSetId = "baseline",
  git: GitPort = systemGit,
): RepositoryToolSet {
  return {
    id,
    definitions: id === "symbols" ? SYMBOL_REPOSITORY_TOOLS : BASELINE_REPOSITORY_TOOLS,
    createExecutor: (cwd, scope) => createRepositoryToolExecutor(cwd, git, scope, id),
    observe: observeRepositoryToolCall,
  };
}
