/**
 * Real-YAML frontmatter access for drift work. The reader's sidebar helper
 * (`parseFrontmatterScalars` in read.ts) deliberately only handles top-level
 * scalars; drift needs the full `references:` list, so this module round-trips
 * the complete block via the `yaml` package.
 */

import { parse, stringify } from "yaml";
import { FrontmatterSchema, type Frontmatter } from "@/lib/wiki/schema";

export type SplitPage = {
  /** Schema-validated view of the frontmatter. */
  frontmatter: Frontmatter;
  /**
   * The raw parsed YAML object. Mutate this (not `frontmatter`) when
   * rewriting the page, so keys outside the schema survive the round-trip.
   */
  data: Record<string, unknown>;
  /** Everything after the closing fence. */
  body: string;
};

/**
 * Split an MDX page into validated frontmatter and body. Returns null when
 * the page has no parseable/valid frontmatter — callers treat that as
 * "drift unknown", not an error.
 */
export function splitPage(source: string): SplitPage | null {
  if (!source.startsWith("---")) return null;
  const close = source.indexOf("\n---", 3);
  if (close === -1) return null;
  const rawYaml = source.slice(source.indexOf("\n", 0) + 1, close);
  // Strip all leading blank lines, not just one — joinPage always inserts a
  // blank line after the fence, so stripping a single newline would grow the
  // body by one blank line per split/join round-trip.
  const body = source.slice(close + 4).replace(/^(?:\r?\n)+/, "");

  let data: unknown;
  try {
    // CRLF pages: the slice up to "\n---" keeps a trailing "\r" that the
    // yaml parser folds into the last scalar. Frontmatter is structural —
    // carriage returns are never content here.
    data = parse(rawYaml.replace(/\r/g, ""));
  } catch {
    return null;
  }
  if (typeof data !== "object" || data === null) return null;
  const parsed = FrontmatterSchema.safeParse(data);
  if (!parsed.success) return null;
  return {
    frontmatter: parsed.data,
    data: data as Record<string, unknown>,
    body,
  };
}

/** Reassemble an MDX page from a (possibly mutated) raw frontmatter object. */
export function joinPage(data: Record<string, unknown>, body: string): string {
  const yaml = stringify(data, { lineWidth: 0 });
  return `---\n${yaml}---\n\n${body}`;
}
