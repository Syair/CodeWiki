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
 *
 * An empty answer is only ever `not-found` when the scan covered every
 * candidate. A scan a bound or an unreadable file cut short says `incomplete`
 * instead, because "not in the files I got to" is not "not in the repository".
 */

import type { Node } from "web-tree-sitter";

import { indexSymbols, OversizedSourceError, resolveSymbol } from "@/lib/drift/symbol-index";
import type { ResolvedSymbol } from "@/lib/drift/symbol";
import { declarationNameNode } from "@/lib/drift/languages";
import { langForPath, withTree, type LangId } from "@/lib/drift/treesitter";
import { MAX_LINES } from "@/lib/source/window";
import { mapBounded } from "@/lib/util/async";
import { toPosixPath } from "@/lib/util/path";

import type { AgentToolDefinition } from "./agent";

/**
 * Files one symbol call may read while looking for the name. Reading is cheap
 * next to parsing, so this bounds only how much of a very large repository one
 * call can cover; past it the scan says it was incomplete.
 */
export const MAX_SYMBOL_READ_FILES = 5_000;
/**
 * Files one symbol call may parse. Only a file that contains the name and has
 * a grammar spends it. Counted over every candidate in path order, it was gone
 * on docs and wiki pages (which sort ahead of `src/` and no grammar covers)
 * before the scan reached any code.
 */
export const MAX_SYMBOL_PARSE_FILES = 400;
export const MAX_SYMBOL_RESULTS = 50;
export const MAX_REFERENCE_RESULTS = 100;
/** Unsupported-language line matches reported alongside, at most. */
const MAX_LEXICAL_MATCHES = 20;
const LEXICAL_MATCHES_PER_FILE = 3;
const MAX_SIGNATURE_CHARS = 300;
const MAX_LINE_CHARS = 200;
const SCAN_CONCURRENCY = 16;

/** `name` or `Container.name`, the same citation shape a Reference uses. */
const SYMBOL_PATTERN = /^[A-Za-z_$][\w$]{0,199}(?:\.[A-Za-z_$][\w$]{0,199})?$/;

export const SYMBOL_ERRORS = {
  symbol: "symbol must be an identifier or Container.identifier.",
  notFound: "No declaration with that name in this invocation's files.",
  incomplete:
    "No match in the files scanned, but the scan was incomplete. Narrow it with path_prefix, or use search_text.",
  notInFile: "That file declares no symbol with that name.",
  unsupported:
    "CodeWiki has no syntax support for this file's language. Use search_text and read_file.",
  oversized: "That file is too large for symbol analysis. Use read_file with a line range.",
  unanalyzable: "CodeWiki could not analyze that file's syntax. Use read_file with a line range.",
} as const;

const PATH_PREFIX = {
  type: "string",
  description:
    "Optional project-relative directory or file to search within. Narrow with it when a result says scanComplete: false.",
} as const;

export const SYMBOL_TOOL_DEFINITIONS: readonly AgentToolDefinition[] = [
  {
    type: "function",
    function: {
      name: "find_symbol",
      description:
        "Find where a function, class, type, method, or constant is declared. Accepts `name` or `Container.name`. Returns each declaration's path, line range, and signature, from CodeWiki's syntax analysis. When no declaration's container matches, every same-named declaration is returned with containerMatched: false.",
      parameters: {
        type: "object",
        properties: {
          symbol: { type: "string", description: "Identifier, or Container.identifier." },
          path_prefix: PATH_PREFIX,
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
        "Read one declaration's full source by name, from the file that declares it. Prefer this to read_file when you know the symbol. containerMatched: false means the file's syntax did not confirm the Container. qualifier.",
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
        "Find where an identifier occurs in tracked source: code occurrences only, not comments or strings, where the language is supported. kind is `declaration` for the name a citable declaration binds (what find_symbol returns) and `use` for every other code occurrence, local bindings included.",
      parameters: {
        type: "object",
        properties: {
          symbol: { type: "string", description: "The identifier to find; a Container. prefix is ignored." },
          path_prefix: PATH_PREFIX,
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

type LineMatch = { path: string; line: number; text: string };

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

function lineMatches(path: string, text: string, word: RegExp): LineMatch[] {
  return text
    .split("\n")
    .flatMap((line, i) => (word.test(line) ? [{ path, line: i + 1, text: clip(line, MAX_LINE_CHARS) }] : []));
}

/** `.`, `./`, `/` and the like: a spelling of the root, which narrows nothing. */
function isRootSpelling(prefix: string): boolean {
  return toPosixPath(prefix)
    .split("/")
    .every((segment) => segment.trim() === "" || segment.trim() === ".");
}

/**
 * Files under `prefix` (a file or a directory), or every file when none is
 * given. Null for a prefix that names nothing in the universe, which answers
 * as the executor's path error, the same in full and scoped mode: an empty
 * scope searched is not a symbol shown absent.
 */
function candidatesOf(
  ctx: SymbolToolContext,
  prefix: unknown,
  normalize: (p: string) => string | null,
): readonly string[] | null {
  if (typeof prefix !== "string" || isRootSpelling(prefix)) return ctx.files;
  const normalized = normalize(prefix);
  if (normalized === null) return null;
  const within = ctx.files.filter((file) => file === normalized || file.startsWith(`${normalized}/`));
  return within.length > 0 ? within : null;
}

type ContainingFile = { path: string; text: string; lang: LangId | null };

type Scan = {
  /** Files whose text contains the name, in scan order. */
  containing: ContainingFile[];
  filesScanned: number;
  /** Candidates past the read budget, plus files that could not be read. */
  missed: number;
};

/**
 * Read the candidates and keep those whose text contains `bare`, the cheap
 * filter that decides what is worth parsing.
 *
 * Files a grammar covers go first, each group in path order: past the read
 * budget it is the docs that go unread rather than the code, and a result
 * limit keeps syntax answers ahead of line matches.
 */
async function scanFor(ctx: SymbolToolContext, candidates: readonly string[], bare: string): Promise<Scan> {
  const ordered = [
    ...candidates.filter((path) => langForPath(path) !== null),
    ...candidates.filter((path) => langForPath(path) === null),
  ];
  const read = ordered.slice(0, MAX_SYMBOL_READ_FILES);
  let unreadable = 0;
  const texts = await mapBounded(read, SCAN_CONCURRENCY, async (path) => {
    const text = await ctx.readSource(path);
    if (text === null) unreadable += 1;
    return text !== null && text.includes(bare) ? text : null;
  });
  const containing = read.flatMap((path, index) => {
    const text = texts[index];
    return text === null ? [] : [{ path, text, lang: langForPath(path) }];
  });
  return { containing, filesScanned: read.length, missed: ordered.length - read.length + unreadable };
}

/**
 * The citation a result answers to: `path#symbol`, the shape a Reference
 * takes. Two declarations can share one (Go methods on different receivers, a
 * Python property's getter and setter); find_symbol flags those ambiguous,
 * since drift could not tell them apart either.
 */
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
  if (candidates === null) return { ok: false, error: ctx.pathError };
  const { bare, container } = splitSymbol(symbol);

  const scan = await scanFor(ctx, candidates, bare);
  const parseable = scan.containing.filter(
    (file): file is ContainingFile & { lang: LangId } => file.lang !== null,
  );
  const parsed = parseable.slice(0, MAX_SYMBOL_PARSE_FILES);
  let unanalyzed = parseable.length - parsed.length;
  const found = await mapBounded(parsed, SCAN_CONCURRENCY, async ({ path, text, lang }) => {
    try {
      const index = await indexSymbols(text, lang);
      return (index.get(bare) ?? []).map((entry) => ({ path, entry }));
    } catch {
      // Oversized, or a tree the walk could not finish (a grammar that failed
      // to load, nesting deeper than the stack): this file goes unanalyzed and
      // the scan says so. One file must not end the Agent's whole invocation.
      unanalyzed += 1;
      return [];
    }
  });

  const word = wordPattern(bare);
  const lexical: LineMatch[] = [];
  for (const file of scan.containing) {
    if (lexical.length >= MAX_LEXICAL_MATCHES) break;
    if (file.lang !== null) continue;
    lexical.push(...lineMatches(file.path, file.text, word).slice(0, LEXICAL_MATCHES_PER_FILE));
  }

  const all = found.flat();
  const strict = container === null ? all : all.filter(({ entry }) => entry.container === container);
  // The drift index takes a container only from an enclosing declaration, so
  // a Go receiver or a Rust impl target never is one and `Session.Login`
  // matches nothing strictly. Then every same-named declaration answers,
  // marked unconfirmed, which is how read_symbol resolves the same citation.
  const unconfirmed = container !== null && strict.length === 0;
  const chosen = unconfirmed ? all : strict;
  const ids = chosen.map(({ path, entry }) => symbolId(path, entry.container, bare));
  const idCounts = new Map<string, number>();
  for (const id of ids) idCounts.set(id, (idCounts.get(id) ?? 0) + 1);
  const declarations = chosen.map(({ path, entry }, i) => ({
    id: ids[i],
    path,
    symbol: `${entry.container ? `${entry.container}.` : ""}${bare}`,
    container: entry.container ?? null,
    startLine: entry.startLine,
    endLine: entry.endLine,
    signature: clip(entry.signature, MAX_SIGNATURE_CHARS),
    ...((idCounts.get(ids[i]) ?? 0) > 1 ? { ambiguous: true } : {}),
    ...(unconfirmed ? { containerMatched: false } : {}),
  }));

  const scanComplete = scan.missed === 0 && unanalyzed === 0;
  if (declarations.length === 0 && lexical.length === 0) {
    return { ok: false, error: scanComplete ? SYMBOL_ERRORS.notFound : SYMBOL_ERRORS.incomplete, scanComplete };
  }
  return {
    ok: true,
    symbols: declarations.slice(0, limit),
    total: declarations.length,
    // Lines in files no grammar covers, marked so: a match, not a declaration.
    lexicalMatches: lexical.slice(0, MAX_LEXICAL_MATCHES),
    filesScanned: scan.filesScanned,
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

  let resolved: ResolvedSymbol | null;
  try {
    resolved = await resolveSymbol(text, lang, symbol);
  } catch (error) {
    // As in find_symbol, a file the analysis cannot finish is this call's
    // answer, never a failure of the whole invocation.
    return {
      ok: false,
      error: error instanceof OversizedSourceError ? SYMBOL_ERRORS.oversized : SYMBOL_ERRORS.unanalyzable,
    };
  }
  if (!resolved) return { ok: false, error: SYMBOL_ERRORS.notInFile };

  // A declaration longer than one window is cut where any window is, and the
  // result says where the rest is, so the evidence is never silently lost.
  const lines = text.split("\n");
  const shownEnd = Math.min(resolved.endLine, resolved.startLine + MAX_LINES - 1);
  const truncated = shownEnd < resolved.endLine;
  const { bare, container } = splitSymbol(symbol);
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
      // The drift rule falls back to the file's own declaration when the
      // qualifier matches none; say so rather than pass one symbol's source
      // off as another's.
      ...(container !== null && resolved.container !== container ? { containerMatched: false } : {}),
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
        // The declared name itself, not any same-spelled child of the
        // declaration: the value in `handler = handler` is a use.
        declaration: parent !== null && (declarationNameNode(parent)?.equals(node) ?? false),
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
  if (candidates === null) return { ok: false, error: ctx.pathError };
  const { bare } = splitSymbol(symbol);
  const word = wordPattern(bare);

  const scan = await scanFor(ctx, candidates, bare);
  const parseable = new Set(
    scan.containing
      .filter((file) => file.lang !== null)
      .slice(0, MAX_SYMBOL_PARSE_FILES)
      .map((file) => file.path),
  );
  const perFile = await mapBounded(scan.containing, SCAN_CONCURRENCY, async ({ path, text, lang }) => {
    const lines = text.split("\n");
    // A file past the parse budget, or one the parser could not finish, still
    // answers, by line and marked lexical: less precise, never missing.
    const occurrences =
      lang && parseable.has(path)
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
    return lineMatches(path, text, word).map((match) => ({ ...match, kind: "match", support: "lexical" as const }));
  });

  const references = perFile.flat();
  const scanComplete = scan.missed === 0;
  if (references.length === 0) {
    return { ok: false, error: scanComplete ? SYMBOL_ERRORS.notFound : SYMBOL_ERRORS.incomplete, scanComplete };
  }
  return {
    ok: true,
    references: references.slice(0, limit),
    total: references.length,
    filesScanned: scan.filesScanned,
    scanComplete,
    truncated: references.length > limit || !scanComplete,
  };
}
