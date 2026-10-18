/**
 * The refresh Agent's response contract (ADR-0039): what a proposal may say, and
 * what applying it to a Page body is allowed to do.
 *
 * Split out of `page-refresh.ts`, which had grown to carry the write seam, the
 * prompts, the evidence gathering, the parsing, the patching, and the run metrics
 * in one file (AUD-013). This half is the adversarial half — everything here is
 * validating text produced by a language model — and it is pure, so it can be
 * reasoned about and tested without a wiki, a git repo, or an Agent.
 *
 * Nothing in here trusts its input. A proposal arrives as whatever the Agent
 * printed to stdout, and every limit below exists because the alternative is a
 * write.
 */

export type AnchoredEdit = {
  find: string;
  replaceWith: string;
};

export type RefreshProposal =
  | { disposition: "patch"; edits: AnchoredEdit[]; summary?: string }
  | { disposition: "unchanged"; summary?: string };

/** Most edits one proposal may carry. A localized refresh is not a rewrite. */
export const MAX_EDITS = 16;
/** Total `find`+`replaceWith` characters across a patch, for the same reason. */
export const MAX_EDIT_TEXT_CHARS = 32_000;

/**
 * Parse an Agent's stdout into a proposal, or the reasons it is unusable.
 *
 * Tolerant about packaging — a fenced block, prose either side of the JSON — and
 * strict about content, because a mis-parsed patch is applied to a real Page.
 * Errors are phrased for the retry prompt: they go back to the Agent verbatim.
 */
export function parseProposal(raw: string): RefreshProposal | { errors: string[] } {
  const trimmed = raw.trim();
  const unfenced = trimmed
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/, "")
    .trim();
  const start = unfenced.indexOf("{");
  const end = unfenced.lastIndexOf("}");
  if (start < 0 || end < start) {
    return { errors: ["Agent response did not contain a JSON object."] };
  }
  let value: unknown;
  try {
    value = JSON.parse(unfenced.slice(start, end + 1));
  } catch (err) {
    return {
      errors: [
        `Agent response was not valid JSON: ${err instanceof Error ? err.message : String(err)}`,
      ],
    };
  }
  if (!value || typeof value !== "object") {
    return { errors: ["Refresh proposal must be a JSON object."] };
  }
  const record = value as Record<string, unknown>;
  const summary =
    typeof record.summary === "string" ? record.summary.trim() : undefined;
  if (record.disposition === "unchanged") {
    return { disposition: "unchanged", ...(summary ? { summary } : {}) };
  }
  if (record.disposition !== "patch" || !Array.isArray(record.edits)) {
    return {
      errors: ['Refresh proposal disposition must be "patch" or "unchanged".'],
    };
  }
  if (record.edits.length === 0 || record.edits.length > MAX_EDITS) {
    return {
      errors: [`Patch must contain between 1 and ${MAX_EDITS} edits.`],
    };
  }
  const edits: AnchoredEdit[] = [];
  let chars = 0;
  for (const [index, rawEdit] of record.edits.entries()) {
    if (!rawEdit || typeof rawEdit !== "object") {
      return { errors: [`Edit ${index + 1} must be an object.`] };
    }
    const edit = rawEdit as Record<string, unknown>;
    if (
      typeof edit.find !== "string" ||
      edit.find.length === 0 ||
      typeof edit.replaceWith !== "string"
    ) {
      return {
        errors: [
          `Edit ${index + 1} requires a non-empty string "find" and string "replaceWith".`,
        ],
      };
    }
    chars += edit.find.length + edit.replaceWith.length;
    edits.push({ find: edit.find, replaceWith: edit.replaceWith });
  }
  if (chars > MAX_EDIT_TEXT_CHARS) {
    return {
      errors: [
        `Patch carries ${chars} characters; localized edits are limited to ${MAX_EDIT_TEXT_CHARS}.`,
      ],
    };
  }
  return {
    disposition: "patch",
    edits,
    ...(summary ? { summary } : {}),
  };
}

/**
 * Apply anchored edits to a Page body, or refuse with reasons.
 *
 * Every anchor must match exactly once: a missing anchor is a stale proposal and
 * an ambiguous one would silently patch the wrong occurrence. Overlapping edits
 * are refused rather than resolved, because the correct result is unknowable —
 * the second edit's `find` was written against text the first one removes.
 */
export function applyAnchoredEdits(
  body: string,
  edits: AnchoredEdit[],
): { body: string } | { errors: string[] } {
  // `index` is carried through the sort below so the overlap message can name
  // the edits the agent actually sent. Sorting reorders these, so a position in
  // the sorted array is meaningless to the caller.
  const ranges: Array<AnchoredEdit & { start: number; end: number; index: number }> = [];
  const errors: string[] = [];
  for (const [index, edit] of edits.entries()) {
    const start = body.indexOf(edit.find);
    if (start < 0) {
      errors.push(
        `Edit ${index + 1} "find" did not match the current Page body.`,
      );
      continue;
    }
    if (body.indexOf(edit.find, start + edit.find.length) >= 0) {
      errors.push(
        `Edit ${index + 1} "find" is ambiguous because it occurs more than once.`,
      );
      continue;
    }
    ranges.push({ ...edit, start, end: start + edit.find.length, index });
  }
  if (errors.length > 0) return { errors };
  ranges.sort((a, b) => a.start - b.start);
  for (let i = 1; i < ranges.length; i++) {
    if (ranges[i].start < ranges[i - 1].end) {
      const [a, b] = [ranges[i - 1].index + 1, ranges[i].index + 1].sort((x, y) => x - y);
      return { errors: [`Edits ${a} and ${b} overlap.`] };
    }
  }
  let cursor = 0;
  let out = "";
  for (const range of ranges) {
    out += body.slice(cursor, range.start);
    out += range.replaceWith;
    cursor = range.end;
  }
  out += body.slice(cursor);
  return { body: out };
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Split one grouped-refresh response into its per-slug proposals.
 *
 * Two gates, both about not attributing one Page's answer to another: a slug must
 * appear in the manifest the Agent echoed back, *and* have its own delimited
 * section. A member that fails either is simply absent from the result, and the
 * caller falls back to refreshing that Page on its own.
 */
export function extractGroupedRefreshProposals(
  stdout: string,
  expectedSlugs: readonly string[],
): Map<string, string> {
  const manifestMatch = stdout.match(/```json\s*([\s\S]*?)```/);
  let manifestSlugs = new Set<string>();
  if (manifestMatch) {
    try {
      const parsed = JSON.parse(manifestMatch[1]) as {
        pages?: Array<{ slug?: unknown }>;
      };
      manifestSlugs = new Set(
        (parsed.pages ?? [])
          .map((page) => page.slug)
          .filter((slug): slug is string => typeof slug === "string"),
      );
    } catch {
      manifestSlugs = new Set();
    }
  }

  const proposals = new Map<string, string>();
  for (const slug of expectedSlugs) {
    if (!manifestSlugs.has(slug)) continue;
    const pattern = new RegExp(
      `<CODEWIKI_REFRESH\\s+slug=["']${escapeRegExp(slug)}["']>([\\s\\S]*?)<\\/CODEWIKI_REFRESH>`,
    );
    const section = stdout.match(pattern)?.[1]?.trim();
    if (section) proposals.set(slug, section);
  }
  return proposals;
}
