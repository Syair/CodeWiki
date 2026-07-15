import type { ValidationResult } from "./validate";

/** Transport-only proof that a spawned Agent reached its intended page end. */
export const CODEWIKI_PAGE_COMPLETE = "CODEWIKI_PAGE_COMPLETE";

function stripFrontmatter(source: string): string {
  if (!source.startsWith("---")) return source;
  const end = source.indexOf("\n---", 3);
  if (end === -1) return source;
  const after = source.indexOf("\n", end + 4);
  return after === -1 ? "" : source.slice(after + 1);
}

/** Preserve structural artifacts while removing content that can imitate them. */
function completionView(source: string): string {
  return stripFrontmatter(source)
    .replace(/```[\s\S]*?```/g, "\n[code block]\n")
    .replace(/`[^`\n]*`/g, "inline code");
}

function heading(line: string): string | null {
  const match = /^(#{1,6})\s+(.+?)\s*$/.exec(line.trim());
  return match ? `${match[1]} ${match[2]}` : null;
}

/**
 * Conservative semantic-shape checks shared by both write paths. These only
 * reject endings that clearly promise missing content; editorial component
 * choice remains prompt guidance rather than a hard page-type schema.
 */
export function validatePageCompleteness(source: string): ValidationResult {
  const lines = completionView(source).split(/\r?\n/);
  const errors: string[] = [];

  for (let i = 0; i < lines.length; i++) {
    const currentHeading = heading(lines[i]);
    if (!currentHeading) continue;
    let next = i + 1;
    while (next < lines.length && lines[next].trim() === "") next++;
    if (next >= lines.length || heading(lines[next])) {
      errors.push(
        `Section "${currentHeading}" has no content — complete or remove the heading before saving.`,
      );
    }
  }

  let lastIndex = lines.length - 1;
  while (lastIndex >= 0 && lines[lastIndex].trim() === "") lastIndex--;
  const lastLine = lastIndex >= 0 ? lines[lastIndex].trim() : "";
  if (lastLine && heading(lastLine)) {
    const message = `Page content ends with the heading "${heading(lastLine)}" — complete that section before saving.`;
    if (!errors.includes(message)) errors.push(message);
  }

  // Closing wrapper tags are presentation, not the final substantive thought.
  let substantiveIndex = lastIndex;
  while (
    substantiveIndex >= 0 &&
    /^<\/[A-Z][A-Za-z0-9]*>\s*$/.test(lines[substantiveIndex].trim())
  ) {
    substantiveIndex--;
    while (substantiveIndex >= 0 && lines[substantiveIndex].trim() === "") {
      substantiveIndex--;
    }
  }
  const substantive =
    substantiveIndex >= 0 ? lines[substantiveIndex].trim() : "";
  if (/[:：]$/.test(substantive)) {
    errors.push(
      `Page content ends with "${substantive.slice(-80)}" — finish the explanation introduced by the trailing colon before saving.`,
    );
  }

  return errors.length === 0 ? { ok: true } : { ok: false, errors };
}
