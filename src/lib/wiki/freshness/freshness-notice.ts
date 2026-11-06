/**
 * The freshness notice: the line an Agent reads before a Page's body, from
 * the same verdict the reader's banner shows (ADR-0041). Transport-neutral,
 * so every binding that serves `get_page` prints it in the same words.
 */

import type { FlaggedReference, PageFreshness } from "./page-freshness";

/** Citations named per list in the notice; the structured lists carry all of them. */
const NOTICE_MAX_CHANGED = 5;

/**
 * The line an Agent reads before the body, or null when there is nothing to
 * say. The verdict's own words lead, so the Agent and the reader banner never
 * disagree; what is added is fact, never a second verdict:
 *
 *   - a Page that cites nothing is called out even when its verdict is quiet,
 *     because "fresh" there means nothing it cites changed, not that anything
 *     was checked (a Category cites nothing by design, ADR-0032);
 *   - an Area whose coarse roll-up stays fresh (ADR-0048) still names the
 *     References under it that moved, whatever the Lag tone;
 *   - a Reference the drift check could not compare is listed as unchecked,
 *     never as changed, and one not compared at all because its evidence is
 *     newer than this checkout is listed apart from both, with no advice to
 *     check it against a source older than it;
 *   - a Checkout remedy (ADR-0059) is always named, in `remedyInstruction`'s
 *     words: the verdict's reason carries them, and where the notice sets
 *     that reason aside it adds them itself, so nothing can hide a remedy;
 *   - under `fetch-then-confirm` it says the next step is a human's, and
 *     which values to hand over: only a human may confirm missing evidence,
 *     after the fetch the remedy's instruction names (in the main checkout,
 *     or through the common dir where there is none), so no Agent can
 *     clear it;
 *   - whatever qualifies the Trunk basis (`basisFacts`, in the strip's
 *     words) follows the basis label, once there is a notice to qualify;
 *   - a clone that is not the code repository this wiki records
 *     (`identityError`, ADR-0059:27) leads with that one configuration
 *     error in place of the basis label, even over a quiet verdict, followed
 *     only by the verdict's headline and reason, as the reader's banner shows
 *     them: every comparison was made against the wrong code, so no citation
 *     is listed and nothing is to be checked against "the current source",
 *     which is another repository's (the reader's dialog withholds that
 *     advice too), and no Page has a remedy of its own to name.
 *
 * It names no tool: Ask's CLI transport reads Pages without `get_source`, so
 * which check to run is left to the tool description and the skills.
 */
export function freshnessNotice(freshness: PageFreshness): string | null {
  if (freshness.identityError) {
    return freshness.tone === "none"
      ? freshness.identityError
      : `${freshness.identityError} ${freshness.headline}. ${freshness.reason}`;
  }
  const notice = verdictNotice(freshness);
  if (!notice || freshness.basisFacts.length === 0) return notice;
  return `${notice} Trunk basis ${freshness.basis ?? "none"} (${freshness.basisFacts.join(", ")}).`;
}

/** The notice the verdict alone makes, before anything about the clone is added. */
function verdictNotice(freshness: PageFreshness): string | null {
  const instruction = freshness.remedy?.instruction ?? "";
  const handOff =
    freshness.remedy?.kind === "fetch-then-confirm"
      ? // It follows the remedy's instruction, which words the fetch for every
        // layout (the main checkout, or the common dir where there is none).
        "A human must run that fetch and confirm in CodeWiki; an Agent cannot. " +
        `Hand these values to a human: ${freshness.missing.join(", ")}.`
      : "";
  const remedy = [instruction, handOff].filter(Boolean).join(" ");
  if (freshness.references === 0) {
    const shelf =
      freshness.role === "category"
        ? "Category shelf: it groups other Pages and cites no code itself; read its children for sourced detail."
        : "Not drift-tracked: this Page cites no code, so CodeWiki cannot check its prose against the source.";
    return remedy ? `${shelf} ${remedy}` : shelf;
  }
  const where = (ref: FlaggedReference) =>
    `${ref.path}${ref.symbol ? `#${ref.symbol}` : ref.lines ? `:${ref.lines[0]}-${ref.lines[1]}` : ""}`;
  const list = (labels: string[]) => {
    const shown = labels.slice(0, NOTICE_MAX_CHANGED);
    const more = labels.length - shown.length;
    return `${shown.join(", ")}${more > 0 ? `, and ${more} more` : ""}`;
  };
  // Unchecked References are listed apart: they could not be compared, which
  // is not evidence that their code changed.
  const flagged = [
    freshness.changed.length
      ? `Changed citations: ${list(freshness.changed.map((ref) => `${where(ref)} (${ref.status})`))}.`
      : "",
    freshness.unchecked.length ? `Could not check: ${list(freshness.unchecked.map(where))}.` : "",
  ].filter(Boolean);
  const check = flagged.length
    ? `${flagged.join(" ")} Check these against the current source, or qualify what rests on them, before relying on this Page.`
    : "";
  // Not evidence of change either way, and this working tree cannot settle
  // them: it predates the code they cite.
  const behind = freshness.checkoutBehind.length
    ? `Not compared, because their evidence is newer than this checkout: ${list(freshness.checkoutBehind.map(where))}.`
    : "";
  const facts = [check, behind].filter(Boolean).join(" ");
  if (
    !freshness.remedy &&
    freshness.role === "area" &&
    freshness.state === "fresh" &&
    freshness.changed.length > 0
  ) {
    // The verdict's reason is the coarse roll-up speaking ("every citation
    // matches"), so it is replaced here rather than set beside a list that
    // contradicts it. The headline is kept, quoted, so the banner still agrees.
    // Under a remedy the verdict's own words lead instead: they name it.
    const lag =
      freshness.lagCommits === null ? asSentence(freshness.lag) : `Lag: ${freshness.lag}.`;
    return (
      `Overview reads "${freshness.headline}": an Area's roll-up is coarse by design, ` +
      `so it stays fresh while individual References change. ${lag} ${facts}`
    );
  }
  if (freshness.tone === "none" && !remedy) return null;
  // The verdict's reason already names its remedy; this keeps it named
  // exactly once whatever built the reason. The hand-off is never the
  // verdict's: the reader's banner speaks to a human, who is the one to act.
  const named =
    freshness.reason.includes(instruction) ? freshness.reason : `${freshness.reason} ${instruction}`;
  const reason = handOff ? `${named} ${handOff}` : named;
  return `${freshness.headline}. ${reason}${facts ? ` ${facts}` : ""}`;
}

function asSentence(text: string): string {
  const trimmed = text.trim();
  return /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`;
}
