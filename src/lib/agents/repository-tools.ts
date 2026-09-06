import { realpath, stat } from "node:fs/promises";
import { extname, relative, resolve, sep } from "node:path";
import type { GitPort } from "@/lib/git";
import { systemGit } from "@/lib/git";
import {
  ALLOWED_SOURCE_EXTENSIONS,
  MAX_LINES,
  openSourceWindow,
  scanSourceFile,
  resolveRealRoot,
} from "@/lib/source/window";
import { normalizeRepositoryPath } from "@/lib/repository-path";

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

async function mapBounded<T, R>(
  values: readonly T[],
  concurrency: number,
  mapper: (value: T, index: number) => Promise<R>,
): Promise<R[]> {
  const out = new Array<R>(values.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (true) {
      const index = next++;
      if (index >= values.length) return;
      out[index] = await mapper(values[index], index);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(concurrency, values.length) }, worker),
  );
  return out;
}

export const DEEPSEEK_REPOSITORY_TOOLS = [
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
    error: "Tool result exceeded the per-call output limit. Narrow the request.",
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
        const canonical = await realpath(resolve(cwd, lexical));
        if (canonical !== root && !canonical.startsWith(root + sep)) return null;
        const metadata = await stat(canonical);
        return { lexical, canonical, directory: metadata.isDirectory() };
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
  return path === root.canonical || path.startsWith(`${root.canonical}${sep}`);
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
    const relativePath = relative(roots.root, canonical).replace(/\\/g, "/");
    return relativePath && relativePath !== "." ? relativePath : null;
  };

  const filesPromise = git.listFiles(cwd).then(async (files) => {
    const universe = [...new Set((files ?? []).filter(searchable))].sort();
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
        error:
          "Repository tool budget exhausted for this invocation. Finish from the evidence already collected.",
      });
    }
    toolChars += encoded.length;
    return encoded;
  };

  return {
    async execute(name, rawArguments) {
      const args = objectArgs(rawArguments);
      if (!args) return bounded({ ok: false, error: "Tool arguments must be a JSON object." });
      const files = await filesPromise;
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
          return bounded({
            ok: false,
            error: "Path is not in this invocation's repository file universe.",
          });
        }
        const readPath = await canonicalScopedPath(path);
        if (readPath === null) {
          return bounded({
            ok: false,
            error: "Path is not in this invocation's repository file universe.",
          });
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
          return bounded({ ok: false, error: "query must contain 1 to 500 characters." });
        }
        const caseSensitive = args.case_sensitive === true;
        const limit = integer(args.limit, 50, MAX_SEARCH_RESULTS);
        const requestedPaths = Array.isArray(args.paths)
          ? args.paths
              .filter((path): path is string => typeof path === "string")
              .map(normalizeRepositoryPath)
          : null;
        if (requestedPaths?.some((path) => path === null || !allowed.has(path))) {
          return bounded({
            ok: false,
            error: "One or more paths are outside this invocation's file universe.",
          });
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
        const perFile = new Array<
          { matches: { path: string; line: number; text: string }[]; found: number } | undefined
        >(candidates.length);
        let nextIndex = 0;
        let filesSearched = 0;
        let filesFailed = 0;
        const worker = async (): Promise<void> => {
          while (nextIndex < candidates.length) {
            const index = nextIndex++;
            const path = candidates[index];
            const scanPath = await canonicalScopedPath(path);
            if (scanPath === null) {
              filesFailed += 1;
              continue;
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
              continue;
            }
            filesSearched += 1;
            perFile[index] = {
              matches: scanned.matches.map((match) => ({ path, ...match })),
              found: scanned.found,
            };
          }
        };
        await Promise.all(
          Array.from({ length: Math.min(SEARCH_CONCURRENCY, candidates.length) }, () =>
            worker(),
          ),
        );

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

      return bounded({ ok: false, error: `Unknown repository tool: ${name}` });
    },
  };
}
