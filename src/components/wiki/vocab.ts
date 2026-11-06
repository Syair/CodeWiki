/**
 * The one place domain vocabulary maps to presentation. Every surface that
 * shows a drift state (CONTEXT.md "Freshness": Fresh/Stale/Broken + the
 * unchecked "unknown") or a page type imports these maps instead of
 * re-declaring them, so no two surfaces draw one state differently.
 *
 * Severity *ordering* is domain, not presentation: import
 * `REF_STATUS_SEVERITY` from `@/lib/drift/classify` for sorting. Page-type
 * *display* order is presentation, so it lives here ({@link PAGE_TYPE_ORDER}).
 * The knowledge graph's WebGL fills take each page type's hue as hex (sigma
 * cannot read Tailwind classes), so {@link PAGE_TYPE_STYLE} carries that too.
 */

import { REF_STATUS_SEVERITY, type RefStatus } from "@/lib/drift/classify";
import type { CoverageTier } from "@/lib/wiki/coverage/coverage";
import type { RepairAction } from "@/lib/wiki/freshness/freshness-verdict";
import type { GenPhase, GenUiPhase } from "@/lib/wiki/generation/gen-events";
import type { LagUnknownCause } from "@/lib/wiki/freshness/lag";
import { NO_MAIN_CHECKOUT_FETCH, type CheckoutRemedy } from "@/lib/wiki/placement/placement-summary";
import { PAGE_TYPES, type PageType } from "@/lib/wiki/page/schema";

/** Freshness dot per drift state. */
export const STATE_DOT: Record<RefStatus, string> = {
  fresh: "bg-emerald-500",
  stale: "bg-amber-500",
  broken: "bg-rose-500",
  unknown: "bg-muted-foreground/40",
};

/** Every drift state, loudest first: the order chips and summaries list them in. */
export const REF_STATUS_LOUDEST_FIRST: readonly RefStatus[] = (
  Object.keys(REF_STATUS_SEVERITY) as RefStatus[]
).sort((a, b) => REF_STATUS_SEVERITY[b] - REF_STATUS_SEVERITY[a]);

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

export const PAGE_TYPE_LABEL: Record<PageType, string> = {
  flow: "Flow",
  overview: "Overview",
  module: "Module",
  glossary: "Glossary",
};

/**
 * Where each page type sits wherever types are listed or sorted: the sidebar's
 * roots and siblings, the graph's legend and filters, the Plan review's
 * groups and type picker. A `Record`, so a new {@link PageType} does not
 * compile until it is placed. Overview leads because Category and Area hubs
 * are Overview Pages, and a reader navigates from a hub (ADR-0013 keeps type
 * out of navigation's *structure*, not its sibling order); VISION's Flow-first
 * priority is a generation bias, applied in the Outline prompt (ADR-0011).
 */
const PAGE_TYPE_RANK: Record<PageType, number> = {
  overview: 0,
  flow: 1,
  module: 2,
  glossary: 3,
};

/** Display order of two page types, for `Array.prototype.sort`. */
export function comparePageTypes(a: PageType, b: PageType): number {
  return PAGE_TYPE_RANK[a] - PAGE_TYPE_RANK[b];
}

/** Every page type, in display order. */
export const PAGE_TYPE_ORDER: readonly PageType[] = [...PAGE_TYPES].sort(comparePageTypes);

/** One page type's hue in every shape a surface draws it. */
type PageTypeStyle = {
  /** The sidebar's 3px left-rail tick. */
  tick: string;
  /** A small dot, as Plan review groups its proposals. */
  dot: string;
  /** The hue as text, for a group heading. */
  text: string;
  /** The type as a badge. */
  badge: string;
  /** The same hue as hex, for the knowledge graph's WebGL fills (ADR-0017). */
  hex: string;
};

/**
 * Each page type's colour, wherever it is drawn: the sidebar tick that lets
 * the eye group by kind without reading titles (the forest does not group
 * by type, ADR-0013), Plan review's groups and badge, and the knowledge
 * graph's node fill. Deliberately clear of the freshness palette
 * (emerald/amber/rose/fuchsia), so a type colour is never misread as a drift
 * state, and the graph's drift rings stay distinct from its fills.
 */
export const PAGE_TYPE_STYLE: Record<PageType, PageTypeStyle> = {
  overview: {
    tick: "bg-violet-500 dark:bg-violet-400",
    dot: "bg-violet-500",
    text: "text-violet-700 dark:text-violet-300",
    badge:
      "bg-violet-50 text-violet-900 ring-1 ring-violet-200 dark:bg-violet-950 dark:text-violet-100 dark:ring-violet-800",
    hex: "#8b5cf6",
  },
  flow: {
    tick: "bg-sky-500 dark:bg-sky-400",
    dot: "bg-sky-500",
    text: "text-sky-700 dark:text-sky-300",
    badge:
      "bg-sky-50 text-sky-900 ring-1 ring-sky-200 dark:bg-sky-950 dark:text-sky-100 dark:ring-sky-800",
    hex: "#0ea5e9",
  },
  module: {
    tick: "bg-cyan-500 dark:bg-cyan-400",
    dot: "bg-cyan-500",
    text: "text-cyan-700 dark:text-cyan-300",
    badge:
      "bg-cyan-50 text-cyan-900 ring-1 ring-cyan-200 dark:bg-cyan-950 dark:text-cyan-100 dark:ring-cyan-800",
    hex: "#06b6d4",
  },
  glossary: {
    tick: "bg-slate-400 dark:bg-slate-500",
    dot: "bg-slate-400",
    text: "text-slate-700 dark:text-slate-300",
    badge:
      "bg-slate-100 text-slate-800 ring-1 ring-slate-200 dark:bg-slate-800 dark:text-slate-200 dark:ring-slate-700",
    hex: "#94a3b8",
  },
};

/** One Coverage tier (ADR-0029's Documented / Mapped / Unmapped) in every shape it is drawn. */
type TierStyle = {
  label: string;
  /** Solid tier colour as a background (legend dots, stat swatches). */
  dotBg: string;
  /** The same colour as an SVG fill / stroke. */
  fill: string;
  stroke: string;
  /** Faint tier wash behind an aggregate node, and the bar's empty track. */
  soft: string;
  /** Tier colour as text, for a percentage beside a count. */
  text: string;
  /** Tier as a pill. */
  chip: string;
};

/**
 * The Coverage tiers as the Coverage dashboard and the Coverage Map draw
 * them. Tailwind classes, not hex: the map is SVG and DOM, so it can read
 * the theme, unlike the knowledge graph's WebGL fills.
 */
export const TIER_STYLE: Record<CoverageTier, TierStyle> = {
  documented: {
    label: "Documented",
    dotBg: "bg-emerald-500",
    fill: "fill-emerald-500",
    stroke: "stroke-emerald-500",
    soft: "fill-emerald-100 dark:fill-emerald-950",
    text: "text-emerald-700 dark:text-emerald-300",
    chip: "bg-emerald-100 text-emerald-900 dark:bg-emerald-950 dark:text-emerald-100",
  },
  mapped: {
    label: "Mapped",
    dotBg: "bg-amber-500",
    fill: "fill-amber-500",
    stroke: "stroke-amber-500",
    soft: "fill-amber-100 dark:fill-amber-950",
    text: "text-amber-700 dark:text-amber-300",
    chip: "bg-amber-100 text-amber-900 dark:bg-amber-950 dark:text-amber-100",
  },
  unmapped: {
    label: "Unmapped",
    dotBg: "bg-rose-500",
    fill: "fill-rose-500",
    stroke: "stroke-rose-500",
    soft: "fill-rose-100 dark:fill-rose-950",
    text: "text-rose-700 dark:text-rose-300",
    chip: "bg-rose-100 text-rose-900 dark:bg-rose-950 dark:text-rose-100",
  },
};

/** Legend, filter, and stat order — worst-covered last, as the totals read. */
export const TIER_ORDER: readonly CoverageTier[] = ["documented", "mapped", "unmapped"];

/** Each repair action's name as a button or a title verb ("Regenerate “Auth”"). */
export const REPAIR_ACTION_LABEL: Record<RepairAction, string> = {
  refresh: "Refresh",
  regenerate: "Regenerate",
  revalidate: "Revalidate",
  investigate: "Investigate",
};

/** The one phase vocabulary every generation dialog shows. */
export const GEN_PHASE_LABEL: Record<GenUiPhase, string> = {
  idle: "Idle",
  spawning: "Spawning agent…",
  "agent-running": "Agent is reading the codebase…",
  "agent-exited": "Agent finished, parsing output…",
  extracting: "Extracting MDX…",
  validating: "Validating components & frontmatter…",
  writing: "Writing page to disk…",
  done: "Done",
  error: "Error",
};

/** The same phases compactly, for a one-line status on a floating surface. */
export const GEN_PHASE_SHORT_LABEL: Record<GenPhase, string> = {
  spawning: "Spawning agent…",
  "agent-running": "Reading the codebase…",
  "agent-exited": "Parsing output…",
  extracting: "Extracting MDX…",
  validating: "Validating…",
  writing: "Writing page…",
};
