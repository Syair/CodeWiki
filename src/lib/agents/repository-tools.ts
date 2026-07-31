import { extname } from "node:path";
import type { GitPort } from "@/lib/git";
import { systemGit } from "@/lib/git";
import {
  ALLOWED_SOURCE_EXTENSIONS,
  MAX_LINES,
  openSourceWindow,
} from "@/lib/source/window";

const MAX_LIST_RESULTS = 500;
const MAX_SEARCH_FILES = 500;
const MAX_SEARCH_RESULTS = 100;
const MAX_TOOL_RESULT_CHARS = 80_000;
const MAX_INVOCATION_TOOL_CHARS = 1_000_000;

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

export function createRepositoryToolExecutor(
  cwd: string,
  git: GitPort = systemGit,
): RepositoryToolExecutor {
  let toolChars = 0;
  const filesPromise = git.listFiles(cwd).then((files) =>
    [...new Set((files ?? []).filter(searchable))].sort(),
  );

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
        const path = typeof args.path === "string" ? args.path.replace(/\\/g, "/") : "";
        if (!allowed.has(path)) {
          return bounded({ ok: false, error: "Path is not in the tracked repository file universe." });
        }
        const start = integer(args.start_line, 1, Number.MAX_SAFE_INTEGER);
        const requestedEnd = integer(args.end_line, start + MAX_LINES - 1, Number.MAX_SAFE_INTEGER);
        const end = Math.max(start, Math.min(requestedEnd, start + MAX_LINES - 1));
        const opened = await openSourceWindow(
          {
            path,
            ...(args.start_line !== undefined || args.end_line !== undefined
              ? { lines: [start, end] as const }
              : {}),
          },
          { cwd },
        );
        return bounded(opened);
      }

      if (name === "search_text") {
        const query = typeof args.query === "string" ? args.query : "";
        if (!query || query.length > 500) {
          return bounded({ ok: false, error: "query must contain 1 to 500 characters." });
        }
        const caseSensitive = args.case_sensitive === true;
        const needle = caseSensitive ? query : query.toLowerCase();
        const limit = integer(args.limit, 50, MAX_SEARCH_RESULTS);
        const requestedPaths = Array.isArray(args.paths)
          ? args.paths.filter((path): path is string => typeof path === "string")
          : null;
        if (requestedPaths?.some((path) => !allowed.has(path.replace(/\\/g, "/")))) {
          return bounded({ ok: false, error: "One or more paths are outside the tracked file universe." });
        }
        const candidates = (requestedPaths
          ? requestedPaths.map((path) => path.replace(/\\/g, "/"))
          : files
        ).slice(0, MAX_SEARCH_FILES);
        const matches: { path: string; line: number; text: string }[] = [];

        for (const path of candidates) {
          let start = 1;
          while (matches.length < limit) {
            const opened = await openSourceWindow(
              { path, lines: [start, start + MAX_LINES - 1] },
              { cwd },
            );
            if (!opened.ok) break;
            const lines = opened.window.body.split("\n");
            for (let index = 0; index < lines.length && matches.length < limit; index++) {
              const haystack = caseSensitive ? lines[index] : lines[index].toLowerCase();
              if (haystack.includes(needle)) {
                matches.push({ path, line: start + index, text: lines[index].slice(0, 500) });
              }
            }
            if (opened.window.endLine >= opened.window.totalLines) break;
            start = opened.window.endLine + 1;
          }
          if (matches.length >= limit) break;
        }

        return bounded({
          ok: true,
          matches,
          filesSearched: candidates.length,
          filesAvailable: files.length,
          truncated:
            matches.length >= limit || (!requestedPaths && files.length > MAX_SEARCH_FILES),
        });
      }

      return bounded({ ok: false, error: `Unknown repository tool: ${name}` });
    },
  };
}
