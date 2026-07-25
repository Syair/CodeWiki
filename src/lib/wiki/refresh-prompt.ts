/**
 * What the refresh Agent is asked (ADR-0039): the single-Page prompt, the retry
 * that follows a rejected proposal, and the grouped prompt that assesses a small
 * batch in one call.
 *
 * Split out of `page-refresh.ts` (AUD-013). These are long string literals whose
 * wording *is* the contract the parser in `refresh-proposal.ts` enforces, and
 * having them inline meant the write seam's control flow was separated from
 * itself by two hundred lines of prose.
 */

import type { Reference } from "./schema";
import { MAX_EDITS } from "./refresh-proposal";
import type { PreparedRefresh } from "./refresh-evidence";

/** Most Pages one grouped Agent call may cover. */
export const MAX_GROUPED_REFRESH_PAGES = 3;

/** A reference as an error-message prefix: `path#symbol: `. */
export function refLabel(ref: Reference): string {
  if (ref.kind === "symbol") return `${ref.path}#${ref.symbol}: `;
  if (ref.kind === "lines") {
    return `${ref.path}#L${ref.lines[0]}-${ref.lines[1]}: `;
  }
  return `${ref.path}: `;
}

/**
 * The single-Page refresh prompt.
 *
 * It names the exact revisions it was built from, because those revisions are
 * re-checked before publication — a proposal is only valid against the Page and
 * source it was shown. The "unchanged" disposition exists so the Agent has an
 * honest answer other than editing: a Page whose prose is still accurate needs a
 * human Revalidation, not a rewrite.
 */
export function buildRefreshPrompt(prepared: PreparedRefresh): string {
  return `You are refreshing one Stale CodeWiki Page with the smallest safe edit.

## Authority and output

- You may propose localized edits or say the Page is unchanged.
- If the prose is still accurate, return disposition "unchanged". This is only a proposal; CodeWiki will require an authorized human or direct change-author Agent to Revalidate it.
- Otherwise return exact anchored edits against the current Page body.
- Do not change YAML frontmatter, Page identity, title, type, role, hierarchy, capabilities, Citations, References, or CrossLinks.
- Preserve all unaffected prose, manual nuance, headings, examples, and components.
- Each "find" string must occur exactly once in the Page body. Use enough surrounding text to make it unique.
- Return at most ${MAX_EDITS} edits.

Return JSON only, with one of these shapes:

{"disposition":"patch","edits":[{"find":"exact current text","replaceWith":"replacement text"}],"summary":"short reason"}
{"disposition":"unchanged","summary":"why the current prose remains accurate"}

## Current Page (exact revision ${prepared.pageRevision})

\`\`\`\`mdx
${prepared.rawSource}
\`\`\`\`

## Current source evidence (revision ${prepared.source.revision})

${prepared.evidence || "No changed Reference evidence was available. Return unchanged only if the Page is genuinely still accurate."}

Return JSON only.`;
}

/**
 * The retry after a rejected proposal: the original prompt, the reasons, and the
 * response that failed. Repeating the rejected text matters — the failure is
 * usually in the proposal's shape or its anchors, which the Agent cannot fix
 * without seeing what it sent.
 */
export function buildRetryPrompt(
  prepared: PreparedRefresh,
  errors: string[],
  rejected: string,
): string {
  return `${buildRefreshPrompt(prepared)}

## Localized repair retry

Your previous proposal was rejected:
${errors.map((error) => `- ${error}`).join("\n")}

Rejected response:
\`\`\`json
${rejected}
\`\`\`

Repair only the proposal. Do not broaden the Page rewrite. Return JSON only.`;
}

/** A page prepared for the grouped prompt: its slug and its own refresh inputs. */
export type PreparedBatchPage = {
  slug: string;
  prepared: PreparedRefresh;
};

/**
 * One prompt covering a small batch.
 *
 * The echoed manifest and the per-slug delimiters are what make the response
 * separable — `extractGroupedRefreshProposals` requires both before it will
 * attribute a proposal to a Page, so a batch that comes back as one blob degrades
 * to per-Page refreshes instead of applying one Page's edits to another.
 *
 * Each member embeds its own single-Page prompt verbatim, including its rules and
 * its revisions, and only the "Return JSON only" framing is overridden.
 */
export function groupedRefreshPrompt(
  pages: readonly PreparedBatchPage[],
): string {
  const manifest = JSON.stringify({
    pages: pages.map(({ slug }) => ({ slug })),
  });
  return `Assess ${pages.length} Stale CodeWiki Pages in one bounded response.

The response contract is strict:
1. Start with this exact manifest in a fenced JSON block: \`${manifest}\`.
2. Then emit one independently extractable section per manifest entry:
   <CODEWIKI_REFRESH slug="PAGE_SLUG">
   {"disposition":"patch","edits":[{"find":"exact current text","replaceWith":"replacement text"}],"summary":"short reason"}
   </CODEWIKI_REFRESH>
3. An unchanged Page uses:
   <CODEWIKI_REFRESH slug="PAGE_SLUG">
   {"disposition":"unchanged","summary":"why the current prose remains accurate"}
   </CODEWIKI_REFRESH>
4. Keep each result independent. Never copy prose, edits, or evidence between Pages.

Each Page below contains its own exact revision, current source, bounded stale
evidence, and localized-edit rules. Follow every instruction except its
single-Page "Return JSON only" framing; the grouped response contract above
replaces that framing.

${pages
  .map(
    ({ slug, prepared }) =>
      `## ${slug}\n\n${buildRefreshPrompt(prepared)}`,
  )
  .join("\n\n---\n\n")}`;
}
