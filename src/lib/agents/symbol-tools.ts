/**
 * Symbol-aware repository tools (COD-211): `find_symbol`, `read_symbol`, and
 * `find_references`.
 *
 * They answer with CodeWiki's own language analysis, the tree-sitter symbol
 * index the drift check already trusts (`drift/symbol-index.ts`), rather than
 * a second, weaker one. Where no grammar exists the answer says so: a file in
 * an unsupported language yields line matches marked `lexical`, never a
 * declaration it could not actually parse.
 *
 * They run inside the repository-tool executor, so every guarantee of the file
 * tools holds unchanged: the tracked-file universe, the scoped allowlist and
 * its canonical containment, the per-call output bound and the invocation's
 * total tool-output budget (ADR-0042, ADR-0043). This module only decides what
 * to answer; the executor decides what it may read and how much it may say.
 */

import type { Node } from "web-tree-sitter";

import { OversizedSourceError, indexSymbols, resolveSymbol } from "@/lib/drift/symbol-index";
import { declarationName } from "@/lib/drift/languages";
import { langForPath, withTree } from "@/lib/drift/treesitter";
import { MAX_LINES } from "@/lib/source/window";
import { mapBounded } from "@/lib/util/async";

import type { AgentToolDefinition } from "./agent";

/** Files one symbol call may parse; beyond it the scan says it was incomplete. */
export const MAX_SYMBOL_SCAN_FILES = 400;
export const MAX_SYMBOL_RESULTS = 50;
export const MAX_REFERENCE_RESULTS = 100;
/** Unsupported-language line matches reported alongside, at most. */
const MAX_LEXICAL_MATCHES = 20;
const MAX_SIGNATURE_CHARS = 300;
const MAX_LINE_CHARS = 200;
const SCAN_CONCURRENCY = 16;

/** `name` or `Container.name`, the same citation shape a Reference uses. */
const SYMBOL_PATTERN = /^[A-Za-z_$][\w$]{0,199}(?:\.[A-Za-z_$][\w$]{0,199})?$/;

export const SYMBOL_ERRORS = {
  symbol: "symbol must be an identifier or Container.identifier.",
  notFound: "No declaration with that name in this invocation's files.",
  notInFile: "That file declares no symbol with that name.",
  unsupported:
    "CodeWiki has no syntax support for this file's language. Use search_text and read_file.",
  oversized: "That file is too large for symbol analysis. Use read_file with a line range.",
} as const;

export const SYMBOL_TOOL_DEFINITIONS: readonly AgentToolDefinition[] = [
  {
    type: "function",
    function: {
      name: "find_symbol",
      description:
        "Find where a function, class, type, method, or constant is declared. Accepts `name` or `Container.name`. Returns each declaration's path, line range, and signature, from CodeWiki's syntax analysis.",
      parameters: {
        type: "object",
        properties: {
          symbol: { type: "string", description: "Identifier, or Container.identifier." },
          path_prefix: {
            type: "string",
            description: "Optional project-relative directory or file to search within.",
          },
          limit: { type: "integer", minimum: 1, maximum: MAX_SYMBOL_RESULTS },
        },
        required: ["symbol"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "read_symbol",
      description:
        "Read one declaration's full source by name, from the file that declares it. Prefer this to read_file when you know the symbol.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Exact project-relative path." },
          symbol: { type: "string", description: "Identifier, or Container.identifier." },
        },
        required: ["path", "symbol"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "find_references",
      description:
        "Find where an identifier is used in tracked source: code occurrences only, not comments or strings, where the language is supported. Each result says whether it is a declaration or a use.",
      parameters: {
        type: "object",
        properties: {
          symbol: { type: "string", description: "The identifier to find; a Container. prefix is ignored." },
          path_prefix: {
            type: "string",
            description: "Optional project-relative directory or file to search within.",
          },
          limit: { type: "integer", minimum: 1, maximum: MAX_REFERENCE_RESULTS },
        },
        required: ["symbol"],
        additionalProperties: false,
      },
    },
  },
];

export const SYMBOL_TOOL_NAMES: ReadonlySet<string> = new Set(
  SYMBOL_TOOL_DEFINITIONS.map((tool) => tool.function.name),
);

/** What the executor lends a symbol call. */
export type SymbolToolContext = {
  /** The invocation's file universe, sorted. */
  files: readonly string[];
  allowed: ReadonlySet<string>;
  /** The executor's own error for a path outside the universe. */
  pathError: string;
  /** The file's text through the executor's containment and scope gates, or null. */
  readSource(path: string): Promise<string | null>;
};

type Args = Record<string, unknown>;

function limitOf(value: unknown, fallback: number, max: number): number {
  return typeof value === "number" && Number.isInteger(value)
    ? Math.max(1, Math.min(max, value))
    : fallback;
}

function splitSymbol(symbol: string): { bare: string; container: string | null } {
  const dot = symbol.lastIndexOf(".");
  return dot === -1
    ? { bare: symbol, container: null }
    : { bare: symbol.slice(dot + 1), container: symbol.slice(0, dot) };
}

function clip(text: string, max: number): string {
  const line = text.trim();
  return line.length > max ? `${line.slice(0, max)}…` : line;
}

function wordPattern(bare: string): RegExp {
  return new RegExp(`(?<![\\w$])${bare.replace(/\$/g, "\\$")}(?![\\w$])`);
}

/** Files under `prefix` (a file or a directory), or every file when none is given. */
function candidatesOf(ctx: SymbolToolContext, prefix: unknown, normalize: (p: string) => string | null): string[] | null {
  if (typeof prefix !== "string" || !prefix.trim()) return [...ctx.files];
  const normalized = normalize(prefix);
  if (normalized === null) return null;
  return ctx.files.filter((file) => file === normalized || file.startsWith(`${normalized}/`));
}

/** The stable identity a result is scored and traced by. */
function symbolId(path: string, container: string | null | undefined, bare: string): string {
  return `${path}#${container ? `${container}.` : ""}${bare}`;
}

export async function findSymbol(
  ctx: SymbolToolContext,
  args: Args,
  normalize: (p: string) => string | null,
): Promise<unknown> {
  const symbol = typeof args.symbol === "string" ? args.symbol.trim() : "";
  if (!SYMBOL_PATTERN.test(symbol)) return { ok: false, error: SYMBOL_ERRORS.symbol };
  const limit = limitOf(args.limit, 20, MAX_SYMBOL_RESULTS);
  const candidates = candidatesOf(ctx, args.path_prefix, normalize);
  if (candidates === null) return { ok: false, error: SYMBOL_ERRORS.notFound };
  const { bare, container } = splitSymbol(symbol);
  const word = wordPattern(bare);

  const scanned = candidates.slice(0, MAX_SYMBOL_SCAN_FILES);
  let oversized = 0;
  let unreadable = 0;
  const perFile = await mapBounded(scanned, SCAN_CONCURRENCY, async (path) => {
    const text = await ctx.readSource(path);
    if (text === null) {
      unreadable += 1;
      return null;
    }
    if (!text.includes(bare)) return null;
    const lang = langForPath(path);
    if (!lang) {
      const lines = text.split("\n");
      const hits = lines.flatMap((line, i) => (word.test(line) ? [{ path, line: i + 1, text: clip(line, MAX_LINE_CHARS) }] : []));
      return { lexical: hits.slice(0, 3), declarations: [] };
    }
    try {
      const index = await indexSymbols(text, lang);
      const declarations = (index.get(bare) ?? [])
        .filter((entry) => container === null || entry.container === container)
        .map((entry) => ({
          id: symbolId(path, entry.container, bare),
          path,
          symbol: `${entry.container ? `${entry.container}.` : ""}${bare}`,
          container: entry.container ?? null,
          startLine: entry.startLine,
          endLine: entry.endLine,
          signature: clip(entry.signature, MAX_SIGNATURE_CHARS),
        }));
      return { lexical: [], declarations };
    } catch (error) {
      if (error instanceof OversizedSourceError) {
        oversized += 1;
        return null;
      }
      throw error;
    }
  });

  const declarations = perFile.flatMap((file) => file?.declarations ?? []);
  const lexical = perFile.flatMap((file) => file?.lexical ?? []).slice(0, MAX_LEXICAL_MATCHES);
  const scanComplete = scanned.length === candidates.length && oversized === 0 && unreadable === 0;
  if (declarations.length === 0 && lexical.length === 0) {
    return { ok: false, error: SYMBOL_ERRORS.notFound, scanComplete };
  }
  return {
    ok: true,
    symbols: declarations.slice(0, limit),
    total: declarations.length,
    // Lines in files no grammar covers, marked so: a match, not a declaration.
    lexicalMatches: lexical,
    filesScanned: scanned.length,
    scanComplete,
    truncated: declarations.length > limit || !scanComplete,
  };
}

export async function readSymbol(
  ctx: SymbolToolContext,
  args: Args,
  normalize: (p: string) => string | null,
): Promise<unknown> {
  const symbol = typeof args.symbol === "string" ? args.symbol.trim() : "";
  if (!SYMBOL_PATTERN.test(symbol)) return { ok: false, error: SYMBOL_ERRORS.symbol };
  const path = typeof args.path === "string" ? normalize(args.path) : null;
  if (path === null || !ctx.allowed.has(path)) return { ok: false, error: ctx.pathError };
  const lang = langForPath(path);
  if (!lang) return { ok: false, error: SYMBOL_ERRORS.unsupported };
  const text = await ctx.readSource(path);
  if (text === null) return { ok: false, error: ctx.pathError };

  let resolved;
  try {
    resolved = await resolveSymbol(text, lang, symbol);
  } catch (error) {
    if (error instanceof OversizedSourceError) return { ok: false, error: SYMBOL_ERRORS.oversized };
    throw error;
  }
  if (!resolved) return { ok: false, error: SYMBOL_ERRORS.notInFile };

  // A declaration longer than one window is cut where any window is, and the
  // result says where the rest is, so the evidence is never silently lost.
  const lines = text.split("\n");
  const shownEnd = Math.min(resolved.endLine, resolved.startLine + MAX_LINES - 1);
  const truncated = shownEnd < resolved.endLine;
  const { bare } = splitSymbol(symbol);
  return {
    ok: true,
    symbol: {
      id: symbolId(path, resolved.container, bare),
      container: resolved.container ?? null,
      signature: clip(resolved.signature, MAX_SIGNATURE_CHARS),
      startLine: resolved.startLine,
      endLine: resolved.endLine,
      ...(resolved.ambiguous
        ? { ambiguous: true, ambiguousContainers: resolved.ambiguousContainers ?? [] }
        : {}),
    },
    // The same window shape read_file returns, so a trace counts it as a read.
    window: {
      path,
      startLine: resolved.startLine,
      endLine: shownEnd,
      body: lines.slice(resolved.startLine - 1, shownEnd).join("\n"),
      truncated,
      ...(truncated ? { remaining: [shownEnd + 1, resolved.endLine] } : {}),
    },
  };
}

/** Every identifier token spelled `bare`, with whether it is the name a declaration binds. */
function identifierOccurrences(root: Node, bare: string): { line: number; declaration: boolean }[] {
  const out: { line: number; declaration: boolean }[] = [];
  const visit = (node: Node) => {
    if (node.type.endsWith("identifier") && node.text === bare) {
      const parent = node.parent;
      out.push({
        line: node.startPosition.row + 1,
        declaration: Boolean(parent && declarationName(parent) === bare && parent.startPosition.row <= node.startPosition.row),
      });
      return;
    }
    for (let i = 0; i < node.namedChildCount; i++) {
      const child = node.namedChild(i);
      if (child) visit(child);
    }
  };
  visit(root);
  return out;
}

export async function findReferences(
  ctx: SymbolToolContext,
  args: Args,
  normalize: (p: string) => string | null,
): Promise<unknown> {
  const symbol = typeof args.symbol === "string" ? args.symbol.trim() : "";
  if (!SYMBOL_PATTERN.test(symbol)) return { ok: false, error: SYMBOL_ERRORS.symbol };
  const limit = limitOf(args.limit, 50, MAX_REFERENCE_RESULTS);
  const candidates = candidatesOf(ctx, args.path_prefix, normalize);
  if (candidates === null) return { ok: false, error: SYMBOL_ERRORS.notFound };
  const { bare } = splitSymbol(symbol);
  const word = wordPattern(bare);

  const scanned = candidates.slice(0, MAX_SYMBOL_SCAN_FILES);
  let unreadable = 0;
  const perFile = await mapBounded(scanned, SCAN_CONCURRENCY, async (path) => {
    const text = await ctx.readSource(path);
    if (text === null) {
      unreadable += 1;
      return [];
    }
    if (!text.includes(bare)) return [];
    const lines = text.split("\n");
    const lang = langForPath(path);
    const occurrences = lang
      ? await withTree(text, lang, (root) => identifierOccurrences(root, bare)).catch(() => null)
      : null;
    if (occurrences) {
      const seen = new Set<string>();
      return occurrences.flatMap(({ line, declaration }) => {
        const key = `${line}:${declaration}`;
        if (seen.has(key)) return [];
        seen.add(key);
        return [{ path, line, text: clip(lines[line - 1] ?? "", MAX_LINE_CHARS), kind: declaration ? "declaration" : "use", support: "syntax" as const }];
      });
    }
    return lines.flatMap((line, i) =>
      word.test(line)
        ? [{ path, line: i + 1, text: clip(line, MAX_LINE_CHARS), kind: "match", support: "lexical" as const }]
        : [],
    );
  });

  const references = perFile.flat();
  const scanComplete = scanned.length === candidates.length && unreadable === 0;
  if (references.length === 0) return { ok: false, error: SYMBOL_ERRORS.notFound, scanComplete };
  return {
    ok: true,
    references: references.slice(0, limit),
    total: references.length,
    filesScanned: scanned.length,
    scanComplete,
    truncated: references.length > limit || !scanComplete,
  };
}
