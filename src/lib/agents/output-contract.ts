/**
 * The structured-output contracts the Agent loops parse: the fenced JSON
 * `agent-json` validates (on the fence reader a generated Page's MDX is read
 * with too) and the grouped per-Page sections. Each prompt half is declared
 * here beside the parser that reads it back, so the instruction a prompt gives
 * and the shape its parser accepts change together, and every prompt that
 * asks for JSON asks the same way.
 */

/** Bound on the validation errors one retry feeds back, by default. */
export const RETRY_ERRORS_MAX_CHARS = 2_000;

/**
 * The tail a prompt carries when an earlier attempt failed validation: the
 * errors, then the request to regenerate. Empty when there are none.
 *
 * Bounded by default. A response can fail on every field of every entry, and a
 * prompt with a size budget (the Scout's, `withinScoutBudget`) must not spend
 * it on error text: past the bound the remaining errors are counted, not
 * listed — the first ones are enough to correct the shape.
 */
export function retryBlock(
  errors: readonly string[] | undefined,
  options: { maxChars?: number } = {},
): string {
  if (!errors || errors.length === 0) return "";
  const maxChars = options.maxChars ?? RETRY_ERRORS_MAX_CHARS;
  const lines: string[] = [];
  let chars = 0;
  for (const error of errors) {
    const line = `- ${error}`;
    if (chars + line.length > maxChars) break;
    lines.push(line);
    chars += line.length + 1;
  }
  if (lines.length === 0) lines.push(`- ${errors[0]}`.slice(0, maxChars));
  const omitted = errors.length - lines.length;
  if (omitted > 0) lines.push(`- …and ${omitted} more`);
  return `

---

Your previous attempt had these problems:

${lines.join("\n")}

Regenerate the JSON, fixing them. Respond with the fenced JSON block only.`;
}

/**
 * The closing section of every JSON-answering prompt: answer with exactly one
 * fenced JSON block shaped like `example`, which {@link extractJson} reads
 * back. `example` is shown verbatim when it is a string, so a
 * prompt can annotate placeholders; any other value is pretty-printed.
 * `notes` adds pass-specific rules before the parse reminder.
 */
export function jsonOutputDiscipline(example: unknown, notes?: string): string {
  const shown = typeof example === "string" ? example : JSON.stringify(example, null, 2);
  return `## Output discipline (strict)

Respond with **ONLY a single fenced JSON code block** — no prose before or after.

\`\`\`json
${shown}
\`\`\`

${notes ? `${notes} ` : ""}Make sure the JSON parses, with no trailing commas.`;
}

/**
 * A response that carries several independently extractable results: a fenced
 * JSON manifest echoing every member's id, then one `<TAG attr="id">…</TAG>`
 * section per member. The prompt quotes {@link GroupedOutput.open} and
 * {@link GroupedOutput.close}, and {@link GroupedOutput.parse} reads exactly
 * that shape back, so delimiter and parser cannot drift apart.
 */
type GroupedOutput = {
  /** The manifest the response must start with, as one JSON line. */
  manifest(entries: readonly ({ id: string } & Record<string, unknown>)[]): string;
  /** The opening delimiter of one member's section. */
  open(id: string): string;
  readonly close: string;
  /**
   * Each expected id that the echoed manifest names, with the text of its own
   * section ("" when the manifest names it but no section follows). An id the
   * manifest omits is absent: one member's answer is never attributed to
   * another, and the caller handles that member on its own.
   */
  parse(stdout: string, expectedIds: readonly string[]): Map<string, string>;
};

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function groupedOutput(tag: string, idAttr: string): GroupedOutput {
  const close = `</${tag}>`;
  return {
    manifest: (entries) =>
      JSON.stringify({
        pages: entries.map(({ id, ...rest }) => ({ [idAttr]: id, ...rest })),
      }),
    open: (id) => `<${tag} ${idAttr}="${id}">`,
    close,
    parse(stdout, expectedIds) {
      const manifestMatch = stdout.match(/```json\s*([\s\S]*?)```/);
      let named = new Set<string>();
      if (manifestMatch) {
        try {
          const parsed = JSON.parse(manifestMatch[1]) as {
            pages?: Array<Record<string, unknown>>;
          };
          named = new Set(
            (parsed.pages ?? [])
              .map((page) => page?.[idAttr])
              .filter((id): id is string => typeof id === "string"),
          );
        } catch {
          named = new Set();
        }
      }
      const sections = new Map<string, string>();
      for (const id of expectedIds) {
        if (!named.has(id)) continue;
        const pattern = new RegExp(
          `<${tag}\\s+${idAttr}=["']${escapeRegExp(id)}["']>([\\s\\S]*?)<\\/${tag}>`,
        );
        sections.set(id, stdout.match(pattern)?.[1] ?? "");
      }
      return sections;
    },
  };
}

/**
 * Pull a payload out of an Agent's full stdout. Agents tend to wrap their
 * response in a fenced code block (sometimes labeled, sometimes bare) and may
 * add commentary before/after even when the prompt forbids it. Every "parse
 * the agent's fenced output" call site — MDX page bodies, the outline JSON,
 * the area-naming JSON — shares this one strategy:
 *
 *   1. For document payloads, prefer the first opening fence and final closing
 *      fence as one envelope, preserving code fences inside it.
 *   2. If there is a fence labeled with one of `labels`, take its body.
 *   3. If there is exactly one fenced block, take its body.
 *   4. If there are several, take the largest whose body passes
 *      `looksLikePayload`.
 *   5. If the raw output itself passes `looksLikeRaw`, take the whole output
 *      (the agent ignored the fence instruction but emitted a valid payload).
 *   6. Otherwise return null — extraction failed and the caller should treat
 *      this as a validation failure.
 */
export function extractFencedBlock(
  stdout: string,
  opts: {
    /** Fence labels accepted as an explicit match (case-insensitive). */
    labels: string[];
    /** Disambiguates between multiple unlabeled fences (largest match wins). */
    looksLikePayload: (body: string) => boolean;
    /** Accepts the whole un-fenced output as the payload. */
    looksLikeRaw: (trimmed: string) => boolean;
    /** Treat a full-output fence as an outer document envelope. */
    preferWholeDocumentEnvelope?: boolean;
    /** How a fence closes in steps 2–4: {@link ANY_CLOSE} unless a caller retries stricter. */
    close?: string;
  },
): string | null {
  const trimmed = stdout.trim();
  if (!trimmed) return null;

  if (opts.preferWholeDocumentEnvelope) {
    // The first fence is the only one eligible to be an outer envelope. If a
    // response contains several independent fenced candidates, treating a
    // later frontmatter-looking fence as an envelope would merge those
    // candidates and bypass the disambiguation below.
    const fences = [
      ...trimmed.matchAll(/^(`{3,})([a-zA-Z0-9_-]*)[ \t]*(?:\r?\n|$)/gm),
    ];
    const opening = fences[0];
    if (opening) {
      const label = opening[2].toLowerCase();
      const labelAllowed =
        label.length === 0 ||
        opts.labels.some((candidate) => candidate.toLowerCase() === label);
      const closings = fences
        .slice(1)
        .filter((fence) => fence[2].length === 0)
        .filter((fence) => fence[1].length >= opening[1].length);
      const firstClosing = closings[0];
      const bodyStart = (opening.index ?? 0) + opening[0].length;
      const hasLaterPayloadCandidate = firstClosing
        ? fences.slice(fences.indexOf(firstClosing) + 1).some((candidate, i, rest) => {
            const candidateLabel = candidate[2].toLowerCase();
            const candidateAllowed =
              candidateLabel.length === 0 ||
              opts.labels.some((allowed) => allowed.toLowerCase() === candidateLabel);
            if (!candidateAllowed) return false;
            const candidateStart = (candidate.index ?? 0) + candidate[0].length;
            const candidateClosing = rest
              .slice(i + 1)
              .find(
                (fence) =>
                  fence[2].length === 0 && fence[1].length >= candidate[1].length,
              );
            if (!candidateClosing || candidateStart >= candidateClosing.index!) return false;
            return opts.looksLikePayload(
              trimmed.slice(candidateStart, candidateClosing.index).trim(),
            );
          })
        : false;
      const closing = hasLaterPayloadCandidate ? undefined : closings.at(-1);
      if (labelAllowed && closing && closing.index !== undefined) {
        if (bodyStart < closing.index) {
          const body = trimmed.slice(bodyStart, closing.index).trim();
          if (opts.looksLikePayload(body)) return body;
        }
      }
    }
  }

  const close = opts.close ?? ANY_CLOSE;
  const labeled = new RegExp(
    "```(?:" + opts.labels.join("|") + ")\\s*\\n([\\s\\S]*?)" + close,
    "i",
  ).exec(trimmed);
  if (labeled) return labeled[1].trim();

  const fences = [...trimmed.matchAll(new RegExp("```[a-zA-Z0-9_-]*\\s*\\n([\\s\\S]*?)" + close, "g"))];
  if (fences.length === 1) return fences[0][1].trim();
  if (fences.length > 1) {
    const candidates = fences.map((m) => m[1].trim()).filter(opts.looksLikePayload);
    if (candidates.length > 0) {
      return candidates.sort((a, b) => b.length - a.length)[0];
    }
  }

  if (opts.looksLikeRaw(trimmed)) return trimmed;
  return null;
}

/** Any fence closes, the body's trailing newline optional: the long-standing rule. */
const ANY_CLOSE = "\\n?```";
/** Only a fence alone on its own line closes. */
const LINE_START_CLOSE = "\\r?\\n[ \\t]*```[ \\t]*(?=\\r?\\n|$)";

/**
 * A JSON object payload: a ```json fence, a lone bare fence, or raw output
 * starting with `{`. `requiredKey` disambiguates when the agent emitted
 * several fences — only a body containing `"<requiredKey>":` is a candidate.
 *
 * `embedded` is for a contract whose answer may be a bare object inside prose
 * or an unclosed fence (the refresh proposal, ADR-0039): when what the fence
 * rule found does not parse, the payload is the outermost `{…}` span of it, or
 * of the whole output when it found nothing, and null when there is no such
 * span.
 */
export function extractJson(
  stdout: string,
  opts: { requiredKey: string; embedded?: boolean },
): string | null {
  const keyPattern = new RegExp(`"${opts.requiredKey}"\\s*:`);
  const fence = {
    labels: ["json"],
    looksLikePayload: (body: string) => keyPattern.test(body),
    looksLikeRaw: (t: string) => t.startsWith("{"),
  };
  const found = fencedJson(stdout, fence);
  if (!opts.embedded || (found !== null && parsesAsJson(found))) return found;
  const within = found ?? stdout.trim();
  const start = within.indexOf("{");
  const end = within.lastIndexOf("}");
  return start < 0 || end < start ? null : within.slice(start, end + 1);
}

function fencedJson(
  stdout: string,
  fence: Omit<Parameters<typeof extractFencedBlock>[1], "close">,
): string | null {
  const found = extractFencedBlock(stdout, fence);
  if (found === null || parsesAsJson(found)) return found;
  // A fenced code block quoted inside a JSON string (an Ask answer quoting a
  // Page's code, COD-214) holds a fence the rule above closes on. A JSON
  // string holds no raw newline, so that inner fence is never alone on its
  // line: retry with only such a fence closing, and keep the retry only when
  // it parses. Whatever parsed before still extracts exactly as before.
  const strict = extractFencedBlock(stdout, { ...fence, close: LINE_START_CLOSE });
  return strict !== null && parsesAsJson(strict) ? strict : found;
}

function parsesAsJson(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}
