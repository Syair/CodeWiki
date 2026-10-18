/**
 * The one place domain vocabulary maps to presentation. Every surface that
 * shows a drift state (CONTEXT.md "Freshness": Fresh/Stale/Broken + the
 * unchecked "unknown") or a page type imports these maps instead of
 * re-declaring them — before this file existed, four components each carried
 * their own copy and the `unknown` dot had drifted to three different
 * opacities.
 *
 * Severity *ordering* is domain, not presentation: import
 * `REF_STATUS_SEVERITY` from `@/lib/drift` for sorting. The knowledge graph's
 * WebGL palette (`graph/graph-theme.ts`) stays separate — sigma needs hex
 * colors, not Tailwind classes — but shares PAGE_TYPE_LABEL from here.
 */

import type { RefStatus } from "@/lib/drift/check";
import type { LagUnknownCause } from "@/lib/wiki/freshness/lag";
import { NO_MAIN_CHECKOUT_FETCH, type CheckoutRemedy } from "@/lib/wiki/citations/placement-summary";
import type { PageType, Reference } from "@/lib/wiki/page/schema";

/**
 * How a **Reference** (CONTEXT.md — a page→code citation) reads in the UI:
 * `path # symbol` for a symbol anchor, `path:start-end` for a line range, the
 * bare `path` for a whole-file citation. One home for what used to be copy-pasted
 * across the reader shell, repair panel, and drift dashboard.
 */
export function refLabel(ref: Reference): string {
  if (ref.kind === "symbol") return `${ref.path} # ${ref.symbol}`;
  if (ref.kind === "lines") return `${ref.path}:${ref.lines[0]}-${ref.lines[1]}`;
  return ref.path;
}

/** Freshness dot per drift state. */
export const STATE_DOT: Record<RefStatus, string> = {
  fresh: "bg-emerald-500",
  stale: "bg-amber-500",
  broken: "bg-rose-500",
  unknown: "bg-muted-foreground/40",
};

/** Freshness badge (pill) per drift state. */
export const STATE_BADGE: Record<RefStatus, string> = {
  fresh:
    "bg-emerald-100 text-emerald-900 dark:bg-emerald-950 dark:text-emerald-100",
  stale: "bg-amber-100 text-amber-900 dark:bg-amber-950 dark:text-amber-100",
  broken: "bg-rose-100 text-rose-900 dark:bg-rose-950 dark:text-rose-100",
  unknown: "bg-muted text-muted-foreground",
};

/** Plain-English meaning of each freshness state — tooltips + legends. */
export const STATE_LABEL: Record<RefStatus, string> = {
  fresh: "Fresh — citations match the code",
  stale: "Stale — code changed since generation",
  broken: "Broken — citations no longer resolve",
  unknown: "Unknown — not checked yet",
};

/**
 * A Reference held out of the comparison because its evidence is newer than
 * this checkout (**Checkout behind**, ADR-0059). Its drift status is
 * `unknown`, but it is not a citation Drift compared and could not decide, so
 * it gets its own label and a hollow dot rather than the unknown fill: the
 * checkout's age is not evidence about the Page either way.
 */
export const CHECKOUT_BEHIND_LABEL = "Newer than this checkout";
export const CHECKOUT_BEHIND_DOT = "border border-muted-foreground/60 bg-transparent";

/**
 * Each **Checkout remedy** as a count names it ("3 pull · 1 fetch, then
 * confirm"). The sentence a reader acts on is `remedyInstruction`'s, which
 * the verdict's reason already ends with; these names never replace it, they
 * only label.
 */
export const REMEDY_NAME: Record<CheckoutRemedy, string> = {
  pull: "pull",
  "fetch-full-history": "fetch full history",
  "fetch-then-confirm": "fetch, then confirm",
};

/**
 * What a Page waiting on each Checkout remedy asks of the reader next, as a
 * drift dashboard row's chip and the banner's Suggested line put it. Pull and
 * fetch full history come first and leave nothing else to do from here. Fetch
 * then confirm ends on the Page itself, whose freshness dialog takes a human's
 * Missing-evidence confirmation (ADR-0059), and the fetch it names is the main
 * checkout's, or the git common dir's where the clone has no main checkout:
 * only the common dir's FETCH_HEAD validates a confirmation (the user's
 * decision of 2026-09-25). A chip has room only to point at `--git-dir`; the
 * instruction it reads out in full says `NO_MAIN_CHECKOUT_FETCH`.
 */
export const REMEDY_STEP: Record<CheckoutRemedy, string> = {
  pull: "pull first",
  "fetch-full-history": "fetch full history first",
  "fetch-then-confirm":
    "fetch in the main checkout (or with git --git-dir where there is none), then confirm from the Page",
};

/**
 * How the reader lists a Freshness verdict's `humanOnly` actions under
 * fetch-then-confirm, before the actions themselves: never "also available",
 * which would put them beside the alternates as though anyone could take
 * them. Each is a human's alone, and only once a fetch in the code
 * repository's main checkout, or through its common dir where it has none,
 * still does not bring the missing evidence.
 */
export const HUMAN_ONLY_AFTER_FETCH =
  "Available to a human after a fetch in the code repository's main checkout " +
  `(or ${NO_MAIN_CHECKOUT_FETCH})`;

/**
 * The one control that sends a Missing-evidence confirmation (ADR-0059),
 * worded as what the person clicking it attests: that they ran the fetch the
 * refusal above it names, after that refusal, and that the `count` values it
 * lists are still missing, so were never on the trunk. It names the fetch by
 * the refusal rather than by place: `monotone-capture.ts` words that fetch
 * for this clone, in the main checkout by its path, or as
 * `git --git-dir=<common dir> fetch` where there is no main checkout (a bare
 * repository with worktrees, a separate git dir), which a label that said
 * "in the main checkout" would contradict. Every surface that confirms (the
 * reader's dialog, the repair panel, the reformat surfaces) shows the refusal
 * above this control.
 */
export function confirmMissingEvidenceLabel(trunk: string | null, count: number): string {
  return (
    `I ran the fetch above: confirm ${count === 1 ? "this was" : "these were"} never on ` +
    `${trunk ?? "the trunk"}`
  );
}

/**
 * Each cause of an Unknown Lag as a count names it ("3 off trunk"), in the
 * order a summary lists them: the Page's own anchor first, then this
 * checkout, then this clone and its git. A Page's sentence for its cause is
 * `lagUnknown`'s, the one table in `lag.ts`; these only label a count. Typed
 * over every cause, so a new one cannot reach a summary unnamed.
 */
export const LAG_UNKNOWN_CAUSE_NAME: Record<LagUnknownCause, string> = {
  "no-anchor": "no anchor",
  "off-line": "off trunk",
  "fetch-first": "missing from this clone",
  "checkout-behind": "newer than this checkout",
  "fetch-full-history": "past shallow history",
  "wrong-repository": "wrong code repository",
  "no-trunk": "no trunk",
  "git-too-old": "git too old",
  "history-unreadable": "history unreadable",
  "git-timed-out": "git timed out",
  failed: "failed",
};

/**
 * Format-health badge — a page whose file no longer parses as valid wiki MDX
 * (frontmatter, locked components, or MDX compile). Deliberately not a
 * RefStatus: freshness asks "did the cited code change?", format health asks
 * "is the file itself still valid?". Fuchsia so it can't be read as `broken`.
 */
export const MALFORMED_BADGE =
  "bg-fuchsia-100 text-fuchsia-900 dark:bg-fuchsia-950 dark:text-fuchsia-100";

export const MALFORMED_LABEL =
  "Malformed — the file no longer parses as wiki MDX";

/** Display label per page type. */
export const PAGE_TYPE_LABEL: Record<PageType, string> = {
  flow: "Flow",
  overview: "Overview",
  module: "Module",
  glossary: "Glossary",
};

/**
 * Left-rail accent per page type — the sidebar tags each page with a 3px tick
 * in its type's color so the eye can group by kind without reading titles
 * (the forest no longer groups by type — ADR-0013). Deliberately clear of the
 * freshness palette (emerald/amber/rose/fuchsia) so a type tick is never
 * misread as a drift dot.
 */
export const TYPE_ACCENT: Record<PageType, string> = {
  overview: "bg-violet-500 dark:bg-violet-400",
  flow: "bg-sky-500 dark:bg-sky-400",
  module: "bg-cyan-500 dark:bg-cyan-400",
  glossary: "bg-slate-400 dark:bg-slate-500",
};
