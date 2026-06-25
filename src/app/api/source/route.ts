import { NextResponse } from "next/server";
import { readFile } from "node:fs/promises";
import { isAbsolute, normalize, resolve, sep } from "node:path";
import { getTargetCwd, getWikiDir } from "@/lib/wiki/target";
import { listSlugs, readPage } from "@/lib/wiki/read";
import { splitPage } from "@/lib/drift/frontmatter";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_LINES = 600;
const MAX_BYTES = 200_000;
const SYMBOL_WINDOW = 60;
const ALLOWED_EXT = new Set([
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".py",
  ".rs",
  ".go",
  ".java",
  ".kt",
  ".rb",
  ".php",
  ".cs",
  ".swift",
  ".md",
  ".mdx",
  ".json",
  ".yaml",
  ".yml",
  ".toml",
  ".prisma",
  ".sql",
  ".css",
  ".scss",
  ".html",
  ".sh",
]);

function extOf(p: string): string {
  const dot = p.lastIndexOf(".");
  return dot === -1 ? "" : p.slice(dot).toLowerCase();
}

/** Shiki language id per extension; null falls back to unhighlighted text. */
const SHIKI_LANG: Record<string, string> = {
  ".ts": "typescript",
  ".tsx": "tsx",
  ".js": "javascript",
  ".jsx": "jsx",
  ".mjs": "javascript",
  ".cjs": "javascript",
  ".py": "python",
  ".rs": "rust",
  ".go": "go",
  ".java": "java",
  ".kt": "kotlin",
  ".rb": "ruby",
  ".php": "php",
  ".cs": "csharp",
  ".swift": "swift",
  ".md": "markdown",
  ".mdx": "mdx",
  ".json": "json",
  ".yaml": "yaml",
  ".yml": "yaml",
  ".toml": "toml",
  ".prisma": "prisma",
  ".sql": "sql",
  ".css": "css",
  ".scss": "scss",
  ".html": "html",
  ".sh": "shellscript",
};

type ShikiHighlighter = import("shiki").Highlighter;
let highlighterPromise: Promise<ShikiHighlighter> | null = null;

function getHighlighter(): Promise<ShikiHighlighter> {
  highlighterPromise ??= import("shiki").then((m) =>
    m.createHighlighter({ themes: ["github-light"], langs: [] }),
  );
  return highlighterPromise;
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/**
 * Per-line highlighted HTML via Shiki tokens, so the modal keeps its own
 * line-number gutter. Returns null on any failure — the client falls back
 * to plain text, never an error.
 */
async function highlightLines(
  body: string,
  ext: string,
): Promise<string[] | null> {
  const lang = SHIKI_LANG[ext];
  if (!lang) return null;
  try {
    const hl = await getHighlighter();
    if (!hl.getLoadedLanguages().includes(lang)) {
      await hl.loadLanguage(lang as Parameters<ShikiHighlighter["loadLanguage"]>[0]);
    }
    const { tokens } = hl.codeToTokens(body, {
      lang: lang as Parameters<ShikiHighlighter["codeToTokens"]>[1]["lang"],
      theme: "github-light",
    });
    return tokens.map((line) =>
      line
        .map((t) =>
          t.color
            ? `<span style="color:${t.color}">${escapeHtml(t.content)}</span>`
            : escapeHtml(t.content),
        )
        .join(""),
    );
  } catch {
    return null;
  }
}

/**
 * Reverse index (CONTEXT.md): pages-that-cite-this-file, computed by
 * inverting every page's references list. `excludeSlug` drops the page the
 * reader is already on.
 */
async function citedBy(
  relPath: string,
  wikiDir: string,
  excludeSlug: string | null,
): Promise<{ slug: string; title: string }[]> {
  const posix = (p: string) => p.replace(/\\/g, "/");
  const wanted = posix(relPath);
  const out: { slug: string; title: string }[] = [];
  for (const slug of await listSlugs(wikiDir)) {
    if (slug === excludeSlug) continue;
    try {
      const raw = await readPage(slug, wikiDir);
      const page = raw ? splitPage(raw.source) : null;
      if (!page) continue;
      if (page.frontmatter.references.some((r) => posix(r.path) === wanted)) {
        out.push({ slug, title: page.frontmatter.title });
      }
    } catch {
      // unreadable page — skip
    }
  }
  return out;
}

/**
 * Find the 1-based line number where a symbol is most likely defined. We
 * scan top-down for the first line matching common declaration shapes
 * (`function symbol`, `class symbol`, `const symbol`, `def symbol`,
 * `export function symbol`, etc.). Best-effort: there is no AST here.
 */
function locateSymbolLine(body: string, symbol: string): number | null {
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

export async function GET(req: Request) {
  const url = new URL(req.url);
  const path = url.searchParams.get("path");
  const symbol = url.searchParams.get("symbol") ?? undefined;
  const linesParam = url.searchParams.get("lines") ?? undefined;
  const fromSlug = url.searchParams.get("from");

  if (!path) return new Response("Missing path", { status: 400 });
  if (isAbsolute(path) || path.includes("\0")) {
    return new Response("Path must be project-relative", { status: 400 });
  }
  if (symbol && symbol.length > 256) {
    return new Response("Symbol too long", { status: 400 });
  }
  if (!ALLOWED_EXT.has(extOf(path))) {
    return new Response(`Extension not allowed: ${extOf(path)}`, {
      status: 400,
    });
  }

  const cwd = await getTargetCwd();
  const wikiDir = await getWikiDir(cwd);
  const abs = resolve(cwd, normalize(path));
  // Containment check — resolved path must be inside cwd.
  if (abs !== cwd && !abs.startsWith(cwd + sep)) {
    return new Response("Path escapes the project root", { status: 400 });
  }

  let raw: string;
  try {
    raw = await readFile(abs, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return new Response("File not found", { status: 404 });
    }
    if (code === "EISDIR") {
      return new Response("Path is a directory", { status: 400 });
    }
    if (code === "EACCES" || code === "EPERM") {
      return new Response("File is not readable", { status: 403 });
    }
    console.error(`[api/source] Failed to read ${abs}:`, err);
    return new Response("Failed to read file", { status: 500 });
  }

  const truncatedByBytes = raw.length > MAX_BYTES;
  const trimmedRaw = truncatedByBytes ? raw.slice(0, MAX_BYTES) : raw;
  const allLines = trimmedRaw.split("\n");

  // Explicit line range wins if provided as "N-M".
  let startLine = 1;
  let endLine = allLines.length;
  let symbolLine: number | null = null;

  if (linesParam) {
    const m = /^(\d+)-(\d+)$/.exec(linesParam);
    if (m) {
      startLine = Math.max(1, parseInt(m[1], 10));
      endLine = Math.min(allLines.length, parseInt(m[2], 10));
    }
  } else if (symbol) {
    symbolLine = locateSymbolLine(raw, symbol);
    if (symbolLine !== null) {
      const half = Math.floor(SYMBOL_WINDOW / 2);
      startLine = Math.max(1, symbolLine - 5);
      endLine = Math.min(allLines.length, symbolLine + half);
    }
  }

  // Final hard cap on returned lines.
  if (endLine - startLine + 1 > MAX_LINES) {
    endLine = startLine + MAX_LINES - 1;
  }

  const body = allLines.slice(startLine - 1, endLine).join("\n");
  const truncated =
    truncatedByBytes || endLine < allLines.length || startLine > 1;

  const [linesHtml, citers] = await Promise.all([
    highlightLines(body, extOf(path)),
    citedBy(path, wikiDir, fromSlug),
  ]);

  return NextResponse.json({
    path,
    symbol: symbol ?? null,
    symbolLine,
    startLine,
    endLine,
    totalLines: allLines.length,
    truncated,
    body,
    linesHtml,
    citedBy: citers,
  });
}
