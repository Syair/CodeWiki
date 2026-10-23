/**
 * Real-YAML frontmatter access for drift work. The reader's sidebar helper
 * (`parseFrontmatterScalars` in read.ts) deliberately only handles top-level
 * scalars; drift needs the full `references:` list, so this module round-trips
 * the complete block via the `yaml` package.
 */

import { parse, stringify } from "yaml";
import { FrontmatterSchema, type Frontmatter } from "@/lib/wiki/page/schema";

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
 * Frontmatter keys that are always strings in our schema. A git short-sha like
 * `9e55896` is valid YAML *scientific notation*, so an unquoted value gets
 * coerced to a number (here, Infinity) and fails `z.string()` — silently
 * dropping the page from every sweep (drift, sidebar, routing map).
 * Same hazard for all-digit shas and numeric-looking titles.
 */
const STRING_SCALAR_KEYS = new Set([
  "id",
  "title",
  "type",
  "parent",
  "provenance",
  "generated_at_sha",
  "generated_at",
  "verified_at_sha",
  "verified_at",
]);

/** Values YAML would coerce away from string (numbers, sci-notation, bools, null). */
const YAML_COERCIBLE =
  /^[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?$|^(?:true|false|null|yes|no|on|off|~|\.inf|\.nan)$/i;

/**
 * Nested keys that are always strings: a Reference's Location commit
 * (ADR-0059). A 12-character all-digit sha turns up in about 1 of 280 stamps,
 * and `1234e5678901` parses as a float, so an unquoted one would read as a
 * number, fail the schema and drop the Page.
 */
const NESTED_STRING_SCALAR_KEYS = new Set(["located_at"]);

/** YAML numbers, the only coercion a hex sha can fall into. */
const YAML_NUMERIC = /^[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?$/;

/**
 * Quote the value of any top-level string-typed key that YAML would otherwise
 * coerce to a non-string. Pure preservation: a quoted string has the same value
 * as the bare token, so this only *prevents* misparsing — and because the
 * coercible tokens have no spaces or quotes, no escaping is needed. Top-level
 * keys (no leading whitespace) get the full rule. Indented keys are touched
 * only when named in {@link NESTED_STRING_SCALAR_KEYS}, and only for a value
 * YAML would read as a number, so every other nested `references` entry and
 * `lines: [1, 9]` are untouched.
 */
function requoteStringScalars(rawYaml: string): string {
  return rawYaml
    .split("\n")
    .map((raw) => {
      // A CRLF block's lines keep their "\r" here (the reader's compile reads
      // the source as stored): it is set aside so the patterns see the text,
      // and put back, so a line only ever gains quotes.
      const cr = raw.endsWith("\r") ? "\r" : "";
      return `${requoteLine(cr ? raw.slice(0, -1) : raw)}${cr}`;
    })
    .join("\n");
}

function requoteLine(line: string): string {
  // Indented, or a sequence item's first key (`- located_at: …`), which
  // YAML allows at column 0 under a top-level key.
  const nested = /^([ \t]*-[ \t]+|[ \t]+)([A-Za-z_][A-Za-z0-9_]*):[ \t]+(\S.*?)[ \t]*$/.exec(line);
  if (nested) {
    const [, lead, key, value] = nested;
    if (!NESTED_STRING_SCALAR_KEYS.has(key)) return line;
    if (!YAML_NUMERIC.test(value)) return line; // quoted, or a genuine string
    return `${lead}${key}: "${value}"`;
  }
  const m = /^([A-Za-z_][A-Za-z0-9_]*):[ \t]+(\S.*?)[ \t]*$/.exec(line);
  if (!m) return line;
  const [, key, value] = m;
  if (!STRING_SCALAR_KEYS.has(key)) return line;
  if (/^["']/.test(value)) return line; // already quoted
  if (!YAML_COERCIBLE.test(value)) return line; // a genuine string — leave it
  return `${key}: "${value}"`;
}

/**
 * `source` with its frontmatter requoted exactly as {@link splitPageRaw}
 * requotes it before parsing, every other byte kept (line breaks, the body,
 * each line's count), for a parser that reads the frontmatter itself: the
 * reader's MDX compile. Without it an unquoted `generated_at_sha: 1234567`,
 * or a Reference's `located_at: 1234e5678901`, parses there as a number and
 * fails the schema, so the reader shows a Page as malformed that drift,
 * get_page and every sweep read without complaint.
 */
export function requoteFrontmatter(source: string): string {
  if (!source.startsWith("---")) return source;
  const close = source.indexOf("\n---", 3);
  if (close === -1) return source;
  const open = source.indexOf("\n", 0) + 1;
  const rawYaml = source.slice(open, close);
  const requoted = requoteStringScalars(rawYaml);
  return requoted === rawYaml ? source : source.slice(0, open) + requoted + source.slice(close);
}

/**
 * Split an MDX page into its **raw** frontmatter object and body, with no
 * schema validation.
 *
 * **Publication** stamps this: a draft cannot satisfy the schema until the
 * fields CodeWiki owns are on it — an unstamped page has no `generated_at_sha`
 * — so stamping reads the raw YAML and the acceptance gate, not this parse,
 * decides whether the result is a valid Page (ADR-0047). Every other caller
 * wants {@link splitPage}, which adds that validation back.
 */
export function splitPageRaw(
  source: string,
): { data: Record<string, unknown>; body: string } | null {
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
    // carriage returns are never content here. Re-quote coercible string
    // scalars first so a sci-notation-shaped sha survives as a string.
    data = parse(requoteStringScalars(rawYaml.replace(/\r/g, "")));
  } catch {
    return null;
  }
  if (typeof data !== "object" || data === null || Array.isArray(data)) {
    return null;
  }
  return { data: data as Record<string, unknown>, body };
}

/**
 * Split an MDX page into validated frontmatter and body. Returns null when
 * the page has no parseable/valid frontmatter — callers treat that as
 * "drift unknown", not an error.
 */
export function splitPage(source: string): SplitPage | null {
  const raw = splitPageRaw(source);
  if (!raw) return null;
  const parsed = FrontmatterSchema.safeParse(raw.data);
  if (!parsed.success) return null;
  return { frontmatter: parsed.data, data: raw.data, body: raw.body };
}

/** Reassemble an MDX page from a (possibly mutated) raw frontmatter object. */
export function joinPage(data: Record<string, unknown>, body: string): string {
  const yaml = stringify(data, { lineWidth: 0 });
  return `---\n${yaml}---\n\n${body}`;
}
