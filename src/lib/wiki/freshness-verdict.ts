/**
 * The one freshness verdict (ADR-0041, COD-177).
 *
 * Drift says *whether* cited code changed, symbol-precisely. **Lag** says how
 * much churn surrounds it. Neither answers "what should I do about it", and
 * before this module each surface answered that for itself: the reader banner
 * offered [Refresh] for stale and [Investigate] for broken, the drift dashboard
 * had its own bulk-refresh eligibility rule, and nothing anywhere used Lag. Two
 * surfaces disagreeing about the same Page is exactly the failure the Drift
 * roll-up already had to be rescued from (COD-167).
 *
 * So: one pure function, one set of user-facing words, consumed by every
 * surface. Pure and total — same inputs in, same verdict out, no I/O — so the
 * truth table below is directly testable.
 *
 * ### The rule
 *
 * The recommendation keys on the **stale-Reference ratio**, with Lag as the
 * escalator. The ratio is symbol-precise and causally tied to whether anchored
 * edits can apply at all (ADR-0039's `needs-full-repair`); Lag escalates when
 * few citations drifted but heavy surrounding churn suggests the Page is
 * missing new material rather than describing old material wrongly. Missing
 * material is regeneration's job at every drift state, Fresh included: Refresh
 * is shown only the changed citations, so it cannot add what churn elsewhere
 * in a cited file introduced.
 *
 * ### Advisory, always
 *
 * The recommendation is a suggestion with its reasoning attached, and every
 * other permitted action stays live beside it (`alternates`). This follows
 * ADR-0028's nudge-not-gate principle: a wrong threshold should cost a bad
 * suggestion, not a blocked user. The one action the verdict genuinely
 * withholds is Refresh on a Broken Page — an anchored edit has nothing left to
 * anchor on, which is a fact about the repair tool, not a policy threshold.
 */

import type { RefStatus } from "@/lib/drift/classify";
import type { FreshnessThresholds } from "./policy";
import { formatLag, type PageLag } from "./lag";

/**
 * What a user may do about a Page's freshness.
 *
 *   `refresh`     — anchored incremental edit (ADR-0039), cheapest, needs
 *                   resolvable citations.
 *   `regenerate`  — rewrite the Page from the current code.
 *   `revalidate`  — assert the Page is still accurate and re-stamp its anchor,
 *                   without rewriting prose.
 *   `investigate` — open the broken citations; there is nothing to automate
 *                   until a human decides what the missing symbol became.
 */
export type RepairAction = "refresh" | "regenerate" | "revalidate" | "investigate";

/** How loudly a surface should render this. `note` is muted, not a warning. */
export type FreshnessTone = "none" | "note" | "warning" | "alert";

export type FreshnessVerdict = {
  /** The Page's rolled-up Drift state (ADR-0002). */
  drift: RefStatus;
  lag: PageLag;
  /** Fraction of References that drifted; 0 for a Page that cites nothing. */
  staleRatio: number;
  tone: FreshnessTone;
  /** One short line naming the state. */
  headline: string;
  /** Why the recommendation is what it is — the one explanation every surface shows. */
  reason: string;
  /** Advisory. Null when nothing needs doing. */
  recommended: RepairAction | null;
  /** Every other action that remains permitted, always offered beside it. */
  alternates: RepairAction[];
};

export type FreshnessInput = {
  drift: RefStatus;
  lag: PageLag;
  /** Per-reference statuses; the ratio is computed here so no caller can differ. */
  refs: readonly { status: RefStatus }[];
};

/** Every action except the ones this state genuinely forbids. */
function others(recommended: RepairAction | null, forbidden: RepairAction[] = []): RepairAction[] {
  const all: RepairAction[] = ["refresh", "regenerate", "revalidate", "investigate"];
  return all.filter(
    (action) => action !== recommended && !forbidden.includes(action),
  );
}

/**
 * Decide what to do about one Page's freshness.
 *
 * The order of the branches is the rule: structural breakage first (nothing to
 * anchor on, so nothing else matters), then an unplaceable anchor (no numeric
 * claim may be made), then the drift state with Lag escalating within it.
 */
export function freshnessVerdict(
  input: FreshnessInput,
  thresholds: FreshnessThresholds,
): FreshnessVerdict {
  const total = input.refs.length;
  const drifted = input.refs.filter(
    (ref) => ref.status === "stale" || ref.status === "broken",
  ).length;
  const staleRatio = total === 0 ? 0 : drifted / total;
  const lagHigh = input.lag.kind === "known" && input.lag.commits >= thresholds.lag;
  const ratioHigh = staleRatio >= thresholds.staleRatio;
  const base = { drift: input.drift, lag: input.lag, staleRatio };

  if (input.drift === "broken") {
    // Refresh is withheld, not deprioritized: an anchored edit needs the cited
    // symbol to still resolve, and here it does not. Only broken citations
    // "no longer resolve"; merely stale ones are counted separately so the
    // sentence stays true when both are present.
    const gone = input.refs.filter((ref) => ref.status === "broken").length;
    const changedToo = drifted - gone;
    return {
      ...base,
      tone: "alert",
      headline: "A cited symbol is gone",
      reason:
        `${gone} of ${total} citation${total === 1 ? "" : "s"} no longer ${gone === 1 ? "resolves" : "resolve"}` +
        `${changedToo > 0 ? `, and ${changedToo} more changed` : ""}. ` +
        `An incremental Refresh has nothing left to anchor on, so start by looking at ` +
        `what the missing code became${lagHigh ? `, and note ${formatLag(input.lag)} landed since` : ""}.`,
      recommended: "investigate",
      alternates: others("investigate", ["refresh"]),
    };
  }

  if (input.lag.kind === "unknown") {
    // ADR-0040's recovery path. Every action stays available; what is withheld
    // is the *number*, not a repair.
    return {
      ...base,
      tone: input.drift === "fresh" ? "note" : "warning",
      headline: "Lag cannot be measured for this Page",
      reason:
        `${input.lag.reason} Drift still reports "${input.drift}" from the captured ` +
        `evidence, but no claim about how far behind trunk this Page is can be made ` +
        `until its anchor is back on trunk.`,
      recommended: input.drift === "fresh" ? "revalidate" : "regenerate",
      alternates: others(input.drift === "fresh" ? "revalidate" : "regenerate"),
    };
  }

  if (input.drift === "unknown") {
    return {
      ...base,
      tone: "note",
      headline: "Some citations could not be checked",
      reason:
        `Drift could not compare every citation against the current tree. ` +
        `${churn(input.lag)} Revalidating re-captures the evidence without rewriting ` +
        `the prose.`,
      recommended: "revalidate",
      alternates: others("revalidate"),
    };
  }

  if (input.drift === "fresh") {
    // A Fresh roll-up does not mean every citation matches. An Area reads a
    // changed citation as Fresh (ADR-0048's coarse roll-up), so `drifted` can
    // be above zero here, and then no sentence may claim that nothing changed
    // or that Refresh has nothing to work from: it has those citations.
    const changed =
      drifted > 0
        ? `${drifted} of ${total} citation${total === 1 ? "" : "s"} changed under this ` +
          `Area, which an Area Page reads as Fresh (ADR-0048)`
        : null;
    if (!lagHigh) {
      const within =
        input.lag.commits === 0
          ? "no trunk commit has touched a cited file since"
          : `${formatLag(input.lag)} touched cited files, which is within this wiki's ` +
            `threshold of ${thresholds.lag}`;
      return {
        ...base,
        tone: "none",
        headline: "Up to date",
        reason: changed
          ? `${changed}; ${within}.`
          : input.lag.commits === 0
            ? "Every citation matches, and no trunk commit has touched a cited file since."
            : `Every citation matches; ${within}.`,
        recommended: null,
        alternates: others(null),
      };
    }
    if (changed) {
      // The stale branch's Lag escalation, in the note's tone: an Area's
      // subsystem moved heavily, so it is probably missing material, which
      // regeneration picks up. Refresh stays live beside it, and here it
      // would have evidence to work from.
      return {
        ...base,
        tone: "note",
        headline: "Possibly incomplete",
        reason:
          `${changed}, and ${formatLag(input.lag)} touched the files it cites — past ` +
          `this wiki's threshold of ${thresholds.lag}. Heavy churn under an overview ` +
          `usually means missing material, which regenerating would pick up; a Refresh ` +
          `can patch only the ${drifted === 1 ? "citation" : "citations"} that changed.`,
        recommended: "regenerate",
        alternates: others("regenerate"),
      };
    }
    // The row ADR-0041 adds: still true, but probably no longer complete. A
    // note, not a banner — nothing here is wrong. It recommends regeneration,
    // not Refresh (amended 2026-09-23): a Refresh Agent is shown only the
    // References whose code changed, and here none did, so it would be sent
    // with no evidence of the new material and could only answer "unchanged".
    return {
      ...base,
      tone: "note",
      headline: "Still accurate, possibly incomplete",
      reason:
        `Every citation still matches, but ${formatLag(input.lag)} touched the files ` +
        `this Page cites. Nothing here is wrong; there may be new material it does not ` +
        `mention yet. A Refresh cannot add it: Refresh works only from citations whose ` +
        `code changed, and the churn landed elsewhere in the cited files, so ` +
        `regenerating is what would pick it up.`,
      recommended: "regenerate",
      alternates: others("regenerate"),
    };
  }

  // Stale: the ratio decides, Lag escalates.
  if (ratioHigh || lagHigh) {
    return {
      ...base,
      tone: "warning",
      headline: "Describes a world that moved",
      reason: ratioHigh
        ? `${drifted} of ${total} citation${total === 1 ? "" : "s"} drifted ` +
          `(${percent(staleRatio)}, at or above this wiki's ${percent(thresholds.staleRatio)} ` +
          `threshold), so an anchored edit would be patching most of the Page. ` +
          `${churn(input.lag)}`
        : `Only ${drifted} of ${total} citation${total === 1 ? "" : "s"} drifted, but ` +
          `${formatLag(input.lag)} touched the files this Page cites — past this wiki's ` +
          `threshold of ${thresholds.lag}. Heavy surrounding churn usually means missing ` +
          `material rather than wrong material.`,
      recommended: "regenerate",
      alternates: others("regenerate"),
    };
  }

  return {
    ...base,
    tone: "warning",
    headline: "A little behind",
    reason:
      `${drifted} of ${total} citation${total === 1 ? "" : "s"} changed ` +
      `(${percent(staleRatio)}). ${churn(input.lag)} Every cited symbol still ` +
      `resolves, so an anchored Refresh can patch just what moved.`,
    recommended: "refresh",
    alternates: others("refresh"),
  };
}

/** The Lag half of a sentence, as its own clause. */
function churn(lag: PageLag): string {
  if (lag.kind === "unknown") return "";
  return lag.commits === 0
    ? "No trunk commit has touched a cited file since."
    : `Trunk has moved on by ${formatLag(lag)}.`;
}

function percent(ratio: number): string {
  return `${Math.round(ratio * 100)}%`;
}
