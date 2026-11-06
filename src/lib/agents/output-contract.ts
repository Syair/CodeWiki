/**
 * The prompt-side halves of the structured-output contracts the Agent loops
 * parse (`agent-json`'s fenced JSON, the grouped per-Page sections). Each is
 * declared once here so the instruction a prompt gives and the shape its
 * parser accepts come from one place, and every prompt that asks for JSON asks
 * the same way.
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
 * fenced JSON block shaped like `example` (`agent-json`'s `extractJson` takes
 * the first such block). `example` is shown verbatim when it is a string, so a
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
export type GroupedOutput = {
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
