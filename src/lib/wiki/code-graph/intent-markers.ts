/**
 * Inline intent-marker scanner for page authoring (COD-52).
 *
 * The "why" of a codebase often lives in inline comments — `NOTE:`, `WHY:`,
 * `HACK:`, `TODO:`, `FIXME:` — exactly the rationale a wiki should capture but
 * that pure structural extraction misses. This collects those markers (kind,
 * text, file, line) so the page-authoring step can fold the documented intent
 * into pages and cite it.
 *
 * Idea borrowed from graphify, which treats these markers as first-class graph
 * nodes (MIT — Copyright (c) 2026 Safi Shamsi). For us they're a *signal to the
 * authoring agent*, not graph nodes (ADR-0016 keeps code/comments out of the
 * page-centric reader graph). Deliberately cheap — a comment scanner, not a
 * parser; no AST. It understands line comments (`//`, `#`) and C-style block
 * comments across languages and recognises a marker at the *start* of a comment
 * (the conventional position), which keeps precision high. It does not parse
 * string literals, so a
 * marker token inside a string that opens a comment-like sequence could be a
 * false positive — acceptable for a hint source.
 */

import { langForPath } from "@/lib/drift/treesitter";

/** One intent marker found in a source comment. */
export type IntentMarker = {
  /** Normalized (upper-case) marker token, e.g. `"WHY"`. */
  kind: string;
  /** The comment text after the marker (and an optional `:`), trimmed. */
  text: string;
  /** Repo-relative file path. */
  file: string;
  /** 1-based line number. */
  line: number;
};

/** The markers recognised by default. Override via `options.markers`. */
export const DEFAULT_MARKERS: readonly string[] = ["NOTE", "WHY", "HACK", "TODO", "FIXME"];

export type IntentMarkerOptions = {
  /** Marker tokens to recognise (case-insensitive). Default `DEFAULT_MARKERS`. */
  markers?: readonly string[];
};

/** Find the earliest comment opener at/after `from`, skipping `://` (URLs/strings). */
function nextOpener(
  line: string,
  from: number,
): { pos: number; len: number; block: boolean } | null {
  let best: { pos: number; len: number; block: boolean } | null = null;
  const consider = (pos: number, len: number, block: boolean) => {
    if (pos !== -1 && (best === null || pos < best.pos)) best = { pos, len, block };
  };

  let p = from;
  for (;;) {
    const k = line.indexOf("//", p);
    if (k === -1) break;
    if (k > 0 && line[k - 1] === ":") {
      p = k + 2; // part of `http://` or similar — not a comment
      continue;
    }
    consider(k, 2, false);
    break;
  }
  consider(line.indexOf("#", from), 1, false);
  consider(line.indexOf("/*", from), 2, true);
  return best;
}

/** Split a source file into comment segments, each tagged with its 1-based line. */
function commentSegments(source: string): { line: number; text: string }[] {
  const segments: { line: number; text: string }[] = [];
  const lines = source.split(/\r?\n/);
  let inBlock = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    let idx = 0;
    while (idx < line.length) {
      if (inBlock) {
        const close = line.indexOf("*/", idx);
        if (close === -1) {
          segments.push({ line: i + 1, text: line.slice(idx) });
          idx = line.length;
        } else {
          segments.push({ line: i + 1, text: line.slice(idx, close) });
          idx = close + 2;
          inBlock = false;
        }
      } else {
        const op = nextOpener(line, idx);
        if (!op) {
          idx = line.length;
        } else if (op.block) {
          inBlock = true;
          idx = op.pos + op.len; // continue scanning the block body on this line
        } else {
          segments.push({ line: i + 1, text: line.slice(op.pos + op.len) });
          idx = line.length; // line comment runs to end of line
        }
      }
    }
  }
  return segments;
}

/**
 * Scan one source file for intent markers. A marker is recognised when a comment
 * — once stripped of leading whitespace and `*` decoration — begins with one of
 * `markers` followed by a word boundary. Matching is case-insensitive; the
 * boundary prevents mid-word false positives (`NOTEBOOK` is not `NOTE`). Returns
 * markers in line order (and column order within a line).
 */
export function scanIntentMarkers(
  file: string,
  source: string,
  options: IntentMarkerOptions = {},
): IntentMarker[] {
  const markers = options.markers ?? DEFAULT_MARKERS;
  const re = new RegExp(`^(${markers.join("|")})\\b[ \\t]*:?[ \\t]*(.*)$`, "i");
  const out: IntentMarker[] = [];
  for (const seg of commentSegments(source)) {
    const text = seg.text.replace(/^[\s*]+/, "");
    const m = re.exec(text);
    if (m) out.push({ kind: m[1].toUpperCase(), text: m[2].trim(), file, line: seg.line });
  }
  return out;
}

/**
 * Collect intent markers across a set of files, ordered by file then line.
 * `read` loads a file's source; unreadable files are skipped. Files whose
 * language we don't recognise are skipped (markers live in source comments).
 */
export async function collectIntentMarkers(
  files: readonly string[],
  read: (path: string) => Promise<string>,
  options: IntentMarkerOptions = {},
): Promise<IntentMarker[]> {
  const out: IntentMarker[] = [];
  for (const file of [...files].sort()) {
    if (langForPath(file) === null) continue;
    let source: string;
    try {
      source = await read(file);
    } catch {
      continue;
    }
    out.push(...scanIntentMarkers(file, source, options));
  }
  return out;
}

/** Render markers as a compact `- file:line [KIND] text` bullet list for a prompt. */
export function formatIntentMarkers(markers: readonly IntentMarker[]): string {
  return markers.map((m) => `- ${m.file}:${m.line} [${m.kind}] ${m.text}`.trimEnd()).join("\n");
}
