import { NextResponse } from "next/server";
import { readFile } from "node:fs/promises";
import { isAbsolute, normalize, resolve, sep } from "node:path";
import { getTargetCwd } from "@/lib/wiki/target";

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

  if (!path) return new Response("Missing path", { status: 400 });
  if (isAbsolute(path) || path.includes("\0")) {
    return new Response("Path must be project-relative", { status: 400 });
  }
  if (!ALLOWED_EXT.has(extOf(path))) {
    return new Response(`Extension not allowed: ${extOf(path)}`, {
      status: 400,
    });
  }

  const cwd = await getTargetCwd();
  const abs = resolve(cwd, normalize(path));
  // Containment check — resolved path must be inside cwd.
  if (abs !== cwd && !abs.startsWith(cwd + sep)) {
    return new Response("Path escapes the project root", { status: 400 });
  }

  let raw: string;
  try {
    raw = await readFile(abs, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return new Response("File not found", { status: 404 });
    }
    throw err;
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

  return NextResponse.json({
    path,
    symbol: symbol ?? null,
    symbolLine,
    startLine,
    endLine,
    totalLines: allLines.length,
    truncated,
    body,
  });
}
