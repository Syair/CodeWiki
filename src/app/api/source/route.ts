/**
 * GET /api/source — the HTTP adapter over the Source window seam
 * (`@/lib/source/window`). The window itself (containment, allowlist, caps,
 * symbol anchoring) lives behind that seam; this route owns only what is
 * HTTP-and-reader-specific: query decoding, the status map, Shiki per-line
 * HTML, and the reverse-index `citedBy` composition.
 */

import { NextResponse } from "next/server";
import { resolveAppWikiTarget } from "@/lib/wiki/target";
import { loadOrBuildRoutingMap } from "@/lib/wiki/routing-map";
import {
  openSourceWindow,
  parseLineRange,
  type SourceWindowErrorCode,
} from "@/lib/source/window";
import type { SourceWireResponse } from "@/lib/source/wire";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const HTTP_STATUS: Record<SourceWindowErrorCode, number> = {
  "not-found": 404,
  "is-directory": 400,
  "not-readable": 403,
  "extension-not-allowed": 400,
  "escapes-root": 400,
};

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
 * Reverse index (CONTEXT.md): pages-that-cite-this-file, answered from the
 * routing map's materialized `byFile` index instead of re-scanning every
 * page's references per request. `excludeSlug` drops the page the reader is
 * already on.
 */
async function citedBy(
  posixPath: string,
  wikiDir: string,
  excludeSlug: string | null,
): Promise<{ slug: string; title: string }[]> {
  const map = await loadOrBuildRoutingMap(wikiDir);
  const byId = new Map(map.pages.map((p) => [p.id, p]));
  const out: { slug: string; title: string }[] = [];
  for (const id of map.byFile[posixPath] ?? []) {
    const page = byId.get(id);
    if (!page || page.slug === excludeSlug) continue;
    out.push({ slug: page.slug, title: page.title });
  }
  return out;
}

export async function GET(req: Request) {
  const url = new URL(req.url);
  const path = url.searchParams.get("path");
  if (!path) return new Response("Missing path", { status: 400 });

  const { cwd, wikiDir } = await resolveAppWikiTarget();

  let result;
  try {
    result = await openSourceWindow(
      {
        path,
        symbol: url.searchParams.get("symbol") ?? undefined,
        lines: parseLineRange(url.searchParams.get("lines")),
      },
      { cwd },
    );
  } catch (err) {
    console.error(`[api/source] Failed to read ${path}:`, err);
    return new Response("Failed to read file", { status: 500 });
  }
  if (!result.ok) {
    return new Response(result.message, { status: HTTP_STATUS[result.code] });
  }

  const w = result.window;
  const [linesHtml, citers] = await Promise.all([
    highlightLines(w.body, w.ext),
    citedBy(w.path, wikiDir, url.searchParams.get("from")),
  ]);

  const body: SourceWireResponse = { ...w, linesHtml, citedBy: citers };
  return NextResponse.json(body);
}
