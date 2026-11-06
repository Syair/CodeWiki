/**
 * Page-purpose derivation for the Routing map and Planning Brief.
 *
 * `purpose` is durable frontmatter for newly planned Pages, but existing wikis
 * must become useful immediately without a mass rewrite. This pure Module owns
 * the fallback order and normalization so every caller sees the same one-line
 * description.
 */

import { replaceCode } from "./page/body-view";

export const MAX_PAGE_PURPOSE_LENGTH = 280;

export function normalizePagePurpose(value: string): string {
  const oneLine = value.replace(/\s+/g, " ").trim();
  if (oneLine.length <= MAX_PAGE_PURPOSE_LENGTH) return oneLine;
  return oneLine.slice(0, MAX_PAGE_PURPOSE_LENGTH - 1).trimEnd() + "…";
}

function atAGlancePurpose(body: string): string | null {
  const match = body.match(/<AtAGlance\b[^>]*\bpurpose\s*=\s*["']([^"']+)["'][^>]*>/i);
  return match?.[1]?.trim() || null;
}

function firstProseSentence(body: string): string | null {
  // Fences and JSX template literals are code; an inline span stays, and its
  // backticks are stripped below so its words read as prose.
  const cleaned = replaceCode(body, (region) => (region.kind === "inline" ? null : " "))
    .replace(/<[^>]+>/g, " ")
    .split(/\r?\n/)
    .filter((line) => !/^\s{0,3}#{1,6}\s+/.test(line))
    .map((line) =>
      line
        .replace(/^\s*[-*+]\s+/, "")
        .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
        .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
        .replace(/[`*_~]/g, "")
        .trim(),
    )
    .filter((line) => line && !line.startsWith("import ") && !line.startsWith("export "))
    .join(" ");
  if (!cleaned) return null;
  const sentence = cleaned.match(/^(.+?[.!?])(?:\s|$)/)?.[1] ?? cleaned;
  return sentence.trim() || null;
}

export function derivePagePurpose(input: {
  purpose?: string | null;
  body?: string | null;
  title: string;
}): string {
  const explicit = input.purpose?.trim();
  if (explicit) return normalizePagePurpose(explicit);
  const body = input.body ?? "";
  return normalizePagePurpose(
    atAGlancePurpose(body) ?? firstProseSentence(body) ?? input.title,
  );
}
