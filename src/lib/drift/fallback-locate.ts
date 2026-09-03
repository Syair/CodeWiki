/**
 * Locating a symbol in a file tree-sitter cannot parse.
 *
 * The source viewer allows ~18 more file types than there are grammars, so
 * "where is this symbol declared?" needs an answer that degrades instead of
 * failing. Tree-sitter stays authoritative wherever it can parse the file; the
 * regex below is the fallback, and this is the one locator shared by drift and
 * the `/api/source` viewer (COD-45) so the two can no longer disagree on a
 * parseable file's symbol.
 */

import { defaultSymbolResolver } from "./symbol-index";
import { langForPath } from "./treesitter";

/**
 * Regex declaration-finder: scans top-down for the first line matching common
 * declaration shapes. Best-effort, no AST.
 */
function regexLocate(body: string, symbol: string): number | null {
  const safe = symbol.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const patterns = [
    new RegExp(`(?:^|\\s)(?:export\\s+)?(?:async\\s+)?function\\s+${safe}\\b`),
    new RegExp(`(?:^|\\s)(?:export\\s+)?class\\s+${safe}\\b`),
    new RegExp(`(?:^|\\s)(?:export\\s+)?(?:const|let|var)\\s+${safe}\\b`),
    new RegExp(`(?:^|\\s)(?:export\\s+)?(?:type|interface|enum)\\s+${safe}\\b`),
    new RegExp(`(?:^|\\s)def\\s+${safe}\\b`),
    new RegExp(`(?:^|\\s)class\\s+${safe}\\b`),
    new RegExp(`^\\s*${safe}\\s*[:=]`),
    new RegExp(`^\\s*${safe}\\s*\\(`),
  ];
  const lines = body.split("\n");
  for (let i = 0; i < lines.length; i++) {
    for (const re of patterns) {
      if (re.test(lines[i])) return i + 1;
    }
  }
  return null;
}

/**
 * The 1-based line where `symbol` is most likely declared in `body`.
 * Tree-sitter is authoritative wherever it can parse the file
 * ({@link langForPath}); {@link regexLocate} is the fallback for the file types
 * it can't.
 */
export async function locateSymbolLine(
  body: string,
  path: string,
  symbol: string,
): Promise<number | null> {
  const lang = langForPath(path);
  if (lang) {
    try {
      const resolved = await defaultSymbolResolver(body, lang, symbol);
      if (resolved) return resolved.startLine;
    } catch {
      // Parser failure (rare) — fall through to the regex.
    }
  }
  return regexLocate(body, symbol);
}
