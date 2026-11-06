/**
 * The one per-extension table (ADR-0001): which grammar parses a file, and
 * which highlighter the reader renders it in. Everything that asks "what is
 * this file" derives from it — `langForPath`, the Source window's allowlist
 * (and so the API Agent's file universe), and the import graph's resolution
 * suffixes — so a file drift parses and a Page cites is always one the reader
 * and an Agent can open. Adding a language is its `grammars.mjs` entry, its
 * node knowledge in `languages.ts`, and its extensions here.
 *
 * Insertion order is load-bearing: import resolution tries a grammar's
 * extensions in the order listed (TypeScript's own target order for JS).
 */

import type { GRAMMAR_WASM } from "./grammars.mjs";

/** A language CodeWiki parses: one key of the grammar manifest. */
export type LangId = keyof typeof GRAMMAR_WASM;

export type SourceExtension = {
  /** The grammar that parses it; absent = openable and citable by line, never parsed. */
  readonly grammar?: LangId;
  /** The highlighter language the reader renders it in (a Shiki id); absent renders plain text. */
  readonly highlight?: string;
};

/** Informational export — not config. Keys are lowercased and include the dot. */
export const SOURCE_EXTENSIONS: Readonly<Record<string, SourceExtension>> = {
  ".ts": { grammar: "typescript", highlight: "typescript" },
  ".mts": { grammar: "typescript", highlight: "typescript" },
  ".cts": { grammar: "typescript", highlight: "typescript" },
  ".tsx": { grammar: "tsx", highlight: "tsx" },
  ".js": { grammar: "javascript", highlight: "javascript" },
  ".jsx": { grammar: "javascript", highlight: "jsx" },
  ".mjs": { grammar: "javascript", highlight: "javascript" },
  ".cjs": { grammar: "javascript", highlight: "javascript" },
  ".py": { grammar: "python", highlight: "python" },
  ".rs": { grammar: "rust", highlight: "rust" },
  ".go": { grammar: "go", highlight: "go" },
  ".java": { grammar: "java", highlight: "java" },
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

/** Lowercased extension of a path, including the dot; "" when it has none. */
export function extensionOf(path: string): string {
  const name = path.slice(Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1);
  const dot = name.lastIndexOf(".");
  return dot <= 0 ? "" : name.slice(dot).toLowerCase();
}

/** The table's entry for a path, or undefined when no surface may open it. */
export function sourceExtension(path: string): SourceExtension | undefined {
  const ext = extensionOf(path);
  return Object.hasOwn(SOURCE_EXTENSIONS, ext) ? SOURCE_EXTENSIONS[ext] : undefined;
}

/** The extensions the given grammars parse, in table order. */
export function extensionsParsedBy(grammars: ReadonlySet<LangId>): string[] {
  return Object.entries(SOURCE_EXTENSIONS)
    .filter(([, entry]) => entry.grammar !== undefined && grammars.has(entry.grammar))
    .map(([ext]) => ext);
}
