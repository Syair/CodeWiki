/**
 * GET /api/source — the HTTP adapter over the Source window seam
 * (`@/lib/source/window`). The window itself (containment, allowlist, caps,
 * symbol anchoring) lives behind that seam; this route owns only what is
 * HTTP-and-reader-specific: query decoding, the status map, Shiki per-line
 * HTML, and the reverse-index `citedBy` composition.
 */

import { NextResponse } from "next/server";
import { resolve } from "node:path";
import { resolveAppWikiTarget } from "@/lib/wiki/runtime/target";
import { citingPagesFor } from "@/lib/wiki/page/routing-map";
import {
  openSourceWindow,
  parseLineRange,
  type SourceWindowErrorCode,
} from "@/lib/source/window";
import type { SourceWireResponse } from "@/lib/source/wire";
import { vscodeFileUri } from "@/lib/source/editor-uri";
import { jsonError } from "@/app/api/http";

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

/**
 * Both themes, always. This is a server route and the reader can toggle the
 * theme after the response is cached, so the payload cannot depend on which
 * theme is current: Shiki's CSS-variables mode emits `--shiki-light` and
 * `--shiki-dark` on every token and the modal picks one with a `dark:` rule.
 * A single-theme payload rendered github-light on the dark `bg-popover` panel
 * at roughly 1:1 contrast.
 */
const CODE_THEMES = { light: "github-light", dark: "github-dark" } as const;

type ShikiHighlighter = import("shiki").Highlighter;
let highlighterPromise: Promise<ShikiHighlighter> | null = null;

function getHighlighter(): Promise<ShikiHighlighter> {
  highlighterPromise ??= import("shiki").then((m) =>
    m.createHighlighter({
      themes: [CODE_THEMES.light, CODE_THEMES.dark],
      langs: [],
    }),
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
 * Serialize a token's dual-theme style into an inline `style` attribute value.
 * Theme JSON is trusted but this HTML is injected with `dangerouslySetInnerHTML`,
 * so only well-formed custom properties and plain values get through.
 */
function styleAttr(htmlStyle: Record<string, string> | undefined): string {
  if (!htmlStyle) return "";
  return Object.entries(htmlStyle)
    .filter(([k, v]) => /^[-a-zA-Z]+$/.test(k) && /^[#\w .,()%-]+$/.test(v))
    .map(([k, v]) => `${k}:${v}`)
    .join(";");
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
      themes: CODE_THEMES,
      // No default `color:` — the modal resolves the variables per theme.
      defaultColor: false,
    });
    return tokens.map((line) =>
      line
        .map((t) => {
          const style = styleAttr(t.htmlStyle);
          return style
            ? `<span style="${style}">${escapeHtml(t.content)}</span>`
            : escapeHtml(t.content);
        })
        .join(""),
    );
  } catch {
    return null;
  }
}

export async function GET(req: Request) {
  const url = new URL(req.url);
  const path = url.searchParams.get("path");
  if (!path) return jsonError("Missing path", 400);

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
    return jsonError("Failed to read file", 500);
  }
  if (!result.ok) {
    return jsonError(result.message, HTTP_STATUS[result.code]);
  }

  const w = result.window;
  const [linesHtml, citers] = await Promise.all([
    highlightLines(w.body, w.ext),
    citingPagesFor(wikiDir, w.path, url.searchParams.get("from")),
  ]);

  const body: SourceWireResponse = {
    ...w,
    editorUri: vscodeFileUri(resolve(cwd, w.path), w.symbolLine),
    linesHtml,
    citedBy: citers,
  };
  return NextResponse.json(body);
}
