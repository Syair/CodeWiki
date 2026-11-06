/**
 * The Page file codec: where a Page's frontmatter block sits in its bytes, and
 * the round-trip between those bytes and a frontmatter object plus body. Every
 * reader and writer of a Page goes through it, the drift engine included, so
 * no module locates the `---` fences by hand. It round-trips the complete
 * block via the `yaml` package, and holds the one lenient scalar reader
 * ({@link readFrontmatterScalar}) for bytes that package rejects.
 */

import { parse, stringify } from "yaml";
import type { z } from "zod";
import { FrontmatterSchema, type Frontmatter } from "./schema";

/**
 * Where a source's frontmatter block sits, as offsets into it: the YAML runs
 * from `yamlStart` (the line after the opening `---`) to `yamlEnd` (the
 * newline before the closing `---`); `fenceEnd` is just past the closing
 * `---`; `bodyStart` is the start of the line after it (the source's length
 * when nothing follows). Null when the source opens with no `---`, or never
 * closes it.
 */
type FrontmatterBounds = {
  yamlStart: number;
  yamlEnd: number;
  fenceEnd: number;
  bodyStart: number;
};

export function frontmatterBounds(source: string): FrontmatterBounds | null {
  if (!source.startsWith("---")) return null;
  const close = source.indexOf("\n---", 3);
  if (close === -1) return null;
  const fenceEnd = close + 4;
  const nextLine = source.indexOf("\n", fenceEnd);
  return {
    yamlStart: source.indexOf("\n") + 1,
    yamlEnd: close,
    fenceEnd,
    bodyStart: nextLine === -1 ? source.length : nextLine + 1,
  };
}

/** The raw YAML between the fences, or null when the source has no block. */
export function frontmatterBlock(source: string): string | null {
  const bounds = frontmatterBounds(source);
  return bounds ? source.slice(bounds.yamlStart, bounds.yamlEnd) : null;
}

/**
 * One scalar as a frontmatter line spells it, read the way YAML reads it, for
 * the lenient readers that salvage what a block still names when the YAML
 * parser rejects it. `text` starts where the value would: a quoted string
 * gives its content; a plain scalar runs to the end of the line, or to a ` #`
 * that opens a comment, and inside a flow collection (`{…, key: x}`) to the
 * next `,`, `}` or `]` too. A `#` where the value would start is a comment,
 * so the line holds no value (""). `end` is where the value stopped in `text`.
 */
export function readFrontmatterScalar(
  text: string,
  opts: { flow?: boolean } = {},
): { value: string; end: number } {
  const lead = /^[ \t]*/.exec(text)![0].length;
  const rest = text.slice(lead);
  const quoted = /^"((?:[^"\\]|\\.)*)"|^'((?:[^']|'')*)'/.exec(rest);
  if (quoted) return { value: quoted[1] ?? quoted[2], end: lead + quoted[0].length };
  if (rest.startsWith("#")) return { value: "", end: lead };
  const stop = (opts.flow ? /[ \t]#|[,}\]]|$/ : /[ \t]#|$/).exec(rest)!;
  return { value: rest.slice(0, stop.index).trimEnd(), end: lead + stop.index };
}

/**
 * Pull the top-level scalars out of a frontmatter block as a flat key→string
 * map, line by line ({@link readFrontmatterScalar}), so the keys a reader
 * lists by (`title`, `type`, `id`, …) survive YAML that no longer parses.
 * Not a YAML parser: nested values are skipped and a key with no scalar value
 * is absent.
 */
export function parseFrontmatterScalars(source: string): Record<string, string> {
  const block = frontmatterBlock(source);
  if (block === null) return {};
  const out: Record<string, string> = {};
  for (const line of block.split(/\r?\n/)) {
    const m = /^([A-Za-z_][A-Za-z0-9_]*):(.*)$/.exec(line);
    if (!m) continue;
    const { value } = readFrontmatterScalar(m[2]);
    if (value !== "") out[m[1]] = value;
  }
  return out;
}

/**
 * Everything after the closing fence's line, line structure kept (leading
 * blank lines included), or the whole source when it has no frontmatter: the
 * text the body validators scan, so a line they report is a line of the body.
 * {@link splitPage}'s `body` instead drops the blank lines {@link joinPage}
 * inserts.
 */
export function bodyAfterFrontmatter(source: string): string {
  const bounds = frontmatterBounds(source);
  return bounds ? source.slice(bounds.bodyStart) : source;
}

export type SplitPage = {
  /** Schema-validated view of the frontmatter. */
  frontmatter: Frontmatter;
  /**
   * The raw parsed YAML object. Mutate this (not `frontmatter`) when
   * rewriting the page, so keys outside the schema survive the round-trip.
   */
  data: Record<string, unknown>;
  /** Everything after the closing fence's line, its leading blank lines dropped. */
  body: string;
};

type AnySchema = z.ZodType;

/** The schema under any optional/nullable/default wrapper. */
function unwrapped(schema: AnySchema): AnySchema {
  let current = schema;
  for (;;) {
    const def = current.def as { type: string; innerType?: AnySchema };
    if (!def.innerType || !["optional", "nullable", "default"].includes(def.type)) {
      return current;
    }
    current = def.innerType;
  }
}

function isStringTyped(schema: AnySchema): boolean {
  const type = (unwrapped(schema).def as { type: string }).type;
  return type === "string" || type === "enum";
}

function stringKeys(shape: Record<string, AnySchema>): string[] {
  return Object.entries(shape)
    .filter(([, schema]) => isStringTyped(schema))
    .map(([key]) => key);
}

/**
 * Frontmatter keys that are always strings, read off {@link FrontmatterSchema}
 * so a string key the schema gains is protected the day it lands. A git
 * short-sha like `9e55896` is valid YAML *scientific notation*, so an unquoted
 * value gets coerced to a number (here, Infinity) and fails `z.string()` —
 * silently dropping the page from every sweep (drift, sidebar, routing map).
 * Same hazard for all-digit shas and numeric-looking titles.
 */
const STRING_SCALAR_KEYS = new Set(stringKeys(FrontmatterSchema.shape));

/** Values YAML would coerce away from string (numbers, sci-notation, bools, null). */
const YAML_COERCIBLE =
  /^[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?$|^(?:true|false|null|yes|no|on|off|~|\.inf|\.nan)$/i;

/**
 * Nested keys that are always strings: a Reference's Location commit
 * (ADR-0059). A 12-character all-digit sha turns up in about 1 of 280 stamps,
 * and `1234e5678901` parses as a float, so an unquoted one would read as a
 * number, fail the schema and drop the Page. Every other nested value keeps
 * YAML's reading, so a numeric `symbol` still fails the schema as written.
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
  if (/^["']/.test(value)) return line;
  if (!YAML_COERCIBLE.test(value)) return line;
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
  const bounds = frontmatterBounds(source);
  if (!bounds) return source;
  const rawYaml = source.slice(bounds.yamlStart, bounds.yamlEnd);
  const requoted = requoteStringScalars(rawYaml);
  return requoted === rawYaml
    ? source
    : source.slice(0, bounds.yamlStart) + requoted + source.slice(bounds.yamlEnd);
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
  const bounds = frontmatterBounds(source);
  if (!bounds) return null;
  const rawYaml = source.slice(bounds.yamlStart, bounds.yamlEnd);
  // Strip all leading blank lines, not just one — joinPage always inserts a
  // blank line after the fence, so stripping a single newline would grow the
  // body by one blank line per split/join round-trip.
  const body = source.slice(bounds.fenceEnd).replace(/^(?:\r?\n)+/, "");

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
