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

import type { RefStatus } from "@/lib/drift";
import type { PageType, Reference } from "@/lib/wiki/schema";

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
  module: "bg-pink-500 dark:bg-pink-400",
  glossary: "bg-slate-400 dark:bg-slate-500",
};
