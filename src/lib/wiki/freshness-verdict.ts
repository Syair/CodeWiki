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
 * truth table below is directly testable. Whether Refresh may run is part of
 * that answer: {@link mayRefresh} and {@link bulkRefreshable} read it off the
 * verdict, so no surface re-derives it from the References.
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
 * ### Advisory, except where the checkout cannot judge
 *
 * The recommendation is a suggestion with its reasoning attached, and every
 * other permitted action stays live beside it (`alternates`). This follows
 * ADR-0028's nudge-not-gate principle: a wrong threshold should cost a bad
 * suggestion, not a blocked user. Refresh is withheld wherever Page refresh
 * would refuse it, for facts about the repair tool rather than policy
 * thresholds: on a Broken Page an anchored edit has nothing left to anchor on;
 * beside a citation Drift could not compare it cannot tell what else moved;
 * and with no Stale citation a Refresh Agent, shown only the changed ones,
 * would have no evidence to edit from. `prepareRefresh` (page-refresh.ts)
 * refuses exactly these as `needs-full-repair` and stays the enforcement point.
 *
 * The other withholding is not a threshold either. When the Page's **Evidence
 * placement** calls for a **Checkout remedy** (ADR-0059: pull the trunk,
 * fetch full history, or fetch and then have a human confirm), this checkout
 * cannot judge the Page: its working tree predates the Page's evidence, its
 * history does not reach it, or it lacks the evidence altogether. The verdict
 * then recommends nothing, offers no stamping action (Refresh, regeneration
 * or Revalidation would capture evidence from the older checkout) and names
 * the remedy in its reason, in the one wording `remedyInstruction` gives. It
 * withholds exactly what Monotone capture (I6) would refuse, and nothing
 * more. The reader's own pull or fetch clears the first two. Missing evidence
 * in a wiki repository may never arrive, because it was never on the trunk;
 * there a human Missing-evidence confirmation is what lets a write replace
 * it, so the stamping actions are listed as `humanOnly` rather than dropped,
 * and no Page is stranded.
 *
 * A clone that fails a Wiki repository's `code.root` check (ADR-0059:27)
 * withholds everything too, for a reason no checkout move clears: it is not
 * known to be the code repository the wiki documents, so every citation was
 * compared with code that may not be the Page's, and Publication refuses
 * every stamp from it as a configuration error. The verdict then recommends
 * and offers nothing, investigation included, since a citation that no longer
 * resolves there says nothing about the Page's own code, and its reason names
 * the configuration error to fix.
 */

import type { NotCompared, RefStatus } from "@/lib/drift/classify";
import type { FreshnessThresholds } from "./policy";
import { formatLag, type LagUnknownCause, type PageLag } from "./lag";
import {
  checkoutRemedy,
  remedyInstruction,
  retargetFix,
  type CheckoutRemedy,
  type PagePlacementSummary,
} from "./placement-summary";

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
export const REPAIR_ACTIONS = ["refresh", "regenerate", "revalidate", "investigate"] as const;
export type RepairAction = (typeof REPAIR_ACTIONS)[number];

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
  /** Advisory. Null when nothing needs doing, or when this checkout cannot judge. */
  recommended: RepairAction | null;
  /**
   * Every other action that remains permitted, offered beside it. Empty under
   * a Checkout remedy, which permits no stamping action, and in a clone that
   * failed the `code.root` check ({@link wrongRepository}).
   */
  alternates: RepairAction[];
  /**
   * The stamping actions only a human may take, and only after fetching in
   * the code repository's main checkout (or through its git common dir where
   * it has none) and confirming the missing evidence
   * (ADR-0059, a Missing-evidence confirmation). Set under `fetch-then-confirm`
   * alone and empty on every other branch; an Agent maps none of them to a
   * tool.
   */
  humanOnly: RepairAction[];
  /**
   * What the reader must do in the code repository before this checkout can
   * judge the Page (ADR-0059); null when nothing. Derived from the Page's
   * evidence values alone, never from Drift or Lag.
   */
  remedy: CheckoutRemedy | null;
  /**
   * The Page was read in a clone that failed the Wiki repository's
   * `code.root` check (ADR-0059:27): `recommended` is null, nothing is
   * offered, and `remedy` is null, since fixing `CODEWIKI_TARGET` or
   * `code.root` is configuration, not a Checkout remedy. The wiki freshness
   * summary counts these Pages apart.
   */
  wrongRepository: boolean;
};

export type FreshnessInput = {
  drift: RefStatus;
  lag: PageLag;
  /** Per-reference statuses; the ratio is computed here so no caller can differ. */
  refs: readonly { status: RefStatus; notCompared?: NotCompared }[];
  /**
   * Where the Page's evidence values sit in this clone. Required, not
   * optional: an optional input is the one a caller silently omits (COD-167),
   * and an omitted placement would recommend a stamping action to a checkout
   * older than the Page. A caller with no placement passes `UNPLACED`.
   */
  placement: PagePlacementSummary;
};

/**
 * Whether Page refresh can run on these References at all: some citation is
 * Stale, and every other one was compared and still resolves. These are the
 * two refusals `prepareRefresh` makes before any Agent is paid, so the
 * verdict never offers a Refresh that would come back `needs-full-repair`.
 */
function refreshCanRun(refs: FreshnessInput["refs"]): boolean {
  return (
    refs.some((ref) => ref.status === "stale") &&
    refs.every((ref) => ref.status === "fresh" || ref.status === "stale")
  );
}

/**
 * Whether Refresh may run on this Page from here: the verdict recommends it or
 * offers it beside the recommendation. A human-only Refresh under
 * fetch-then-confirm is not included; it needs a Missing-evidence
 * confirmation, which a surface reads off `humanOnly`.
 */
export function mayRefresh(verdict: Pick<FreshnessVerdict, "recommended" | "alternates">): boolean {
  return verdict.recommended === "refresh" || verdict.alternates.includes("refresh");
}

/**
 * Whether a run over many Pages refreshes this one: only when the verdict
 * recommends it (ADR-0041, amended 2026-11-06). Nobody reads each Page's
 * reasoning in bulk, so the advice is what is followed; refreshing a Page the
 * verdict sends elsewhere is a per-Page choice. The drift dashboard's bulk
 * Refresh and `codewiki sweep` (ADR-0063) both select by it.
 */
export function bulkRefreshable(verdict: Pick<FreshnessVerdict, "recommended">): boolean {
  return verdict.recommended === "refresh";
}

/**
 * Sentences joined by one space, an empty one dropped: a Lag clause that has
 * nothing to say must leave no double space and no trailing one. Every
 * non-empty clause keeps the bytes it had when these were template literals.
 */
function sentences(...parts: string[]): string {
  return parts.filter((part) => part !== "").join(" ");
}

/**
 * The Lag causes ADR-0040:19's recovery answers: the anchor is off the trunk
 * (or absent from an in-repo clone, which proves it so), there is none, or git
 * timed out walking. Every other cause is a fact about this checkout or this
 * git, which a Revalidation or regeneration cannot change, so it gets no Lag
 * branch. `fetch-first` is not among them: its anchor is missing evidence,
 * which the fetch-then-confirm branch answers before this one is reached.
 */
const RECOVERY_CAUSES: ReadonlySet<LagUnknownCause> = new Set<LagUnknownCause>([
  "no-anchor",
  "off-line",
  "git-timed-out",
]);

/**
 * Decide what to do about one Page's freshness.
 *
 * The order of the branches is the rule:
 *
 *   0. **another repository**: the clone failed the Wiki repository's
 *      `code.root` check (ADR-0059:27), so no reading of this Page is about
 *      its own code, and no write from here is accepted. A warning, or an
 *      alert when Broken, that recommends nothing, offers nothing, and names
 *      the configuration error. It precedes Broken because what no longer
 *      resolves here may never have been the Page's code.
 *   1. **broken**: structural breakage first, since there is nothing to
 *      anchor on and nothing else matters. Under a Checkout remedy it still
 *      investigates, offers nothing beside it and names the remedy; under
 *      fetch then confirm, regeneration and Revalidation stay open to a
 *      human (`humanOnly`).
 *   2. **pull** or **fetch full history**: this checkout cannot judge the
 *      Page, so a note that recommends nothing and offers nothing.
 *   3. **fetch then confirm**: evidence missing from a wiki repository's code
 *      clone. A note that recommends nothing and offers nothing to an Agent;
 *      the stamping actions are a human's, after a fetch and a confirmation.
 *   4. **Lag unknown** with an off-line, absent in-repo or timed-out anchor:
 *      ADR-0040's revalidate-or-regenerate recovery, since no numeric claim
 *      may be made.
 *   5-7. **drift unknown, fresh, stale**, with Lag escalating within them.
 *      A Lag no Revalidation can restore (no trunk, git too old, unreadable
 *      history, a failed walk) reads here too, without escalating anything.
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
  const remedy = checkoutRemedy(input.placement);
  const instruction = remedy ? remedyInstruction(remedy, input.placement.trunk) : "";
  const refreshable = refreshCanRun(input.refs);
  /** Every action except the recommendation and a Refresh that cannot run. */
  const others = (recommended: RepairAction | null): RepairAction[] =>
    REPAIR_ACTIONS.filter(
      (action) => action !== recommended && (action !== "refresh" || refreshable),
    );
  const base = {
    drift: input.drift,
    lag: input.lag,
    staleRatio,
    remedy,
    humanOnly: [] as RepairAction[],
    wrongRepository: false,
  };

  if (input.placement.wrongRepository) {
    // Ahead of Broken: every action on this Page would be judged against code
    // that is not known to be its own, and Publication refuses every stamp
    // from this clone (ADR-0059:27). The drift state and its tone stay as
    // computed, so Broken still reads loud; only the advice is withheld.
    const gone = input.refs.filter((ref) => ref.status === "broken").length;
    const counted =
      gone > 0
        ? `${gone} of ${total} citation${total === 1 ? "" : "s"} no longer ` +
          `${gone === 1 ? "resolves" : "resolve"} in this clone.`
        : drifted > 0
          ? `${drifted} of ${total} citation${total === 1 ? "" : "s"} changed in this clone.`
          : "";
    return {
      ...base,
      remedy: null,
      wrongRepository: true,
      tone: input.drift === "broken" ? "alert" : "warning",
      headline: "Not read against this wiki's code",
      reason: sentences(counted, WRONG_REPOSITORY_REASON),
      recommended: null,
      alternates: [],
    };
  }

  if (input.drift === "broken") {
    // Refresh is withheld, not deprioritized (`refreshCanRun`): an anchored
    // edit needs the cited symbol to still resolve, and here it does not. Only broken citations
    // "no longer resolve"; merely stale ones are counted separately so the
    // sentence stays true when both are present. Broken is computed over the
    // citations this checkout could compare, so it stays loud under a remedy,
    // which then withholds every stamping alternate.
    const gone = input.refs.filter((ref) => ref.status === "broken").length;
    const changedToo = drifted - gone;
    return {
      ...base,
      tone: "alert",
      headline: "A cited symbol is gone",
      reason: sentences(
        `${gone} of ${total} citation${total === 1 ? "" : "s"} no longer ${gone === 1 ? "resolves" : "resolve"}` +
          `${changedToo > 0 ? `, and ${changedToo} more changed` : ""}.`,
        `An incremental Refresh has nothing left to anchor on, so start by looking at ` +
          `what the missing code became${lagHigh ? `, and note ${formatLag(input.lag)} landed since` : ""}.`,
        instruction,
      ),
      recommended: "investigate",
      alternates: remedy ? [] : others("investigate"),
      // Refresh stays withheld from a human too: what stops it is the missing
      // symbol, not the missing evidence.
      humanOnly: remedy === "fetch-then-confirm" ? ["regenerate", "revalidate"] : [],
    };
  }

  if (remedy === "fetch-then-confirm") {
    // ADR-0059's third branch. No Agent may stamp past missing evidence; a
    // human may, once a fetch in the main checkout (or through the common
    // dir where there is none) still does not bring it and they confirm it
    // was never on the trunk. Refresh joins the human's actions only where it
    // can run at all.
    return {
      ...base,
      tone: "note",
      headline: "Evidence missing from this clone",
      reason: sentences(missingReason(input.placement.missing), instruction),
      recommended: null,
      alternates: [],
      humanOnly: refreshable
        ? ["refresh", "regenerate", "revalidate"]
        : ["regenerate", "revalidate"],
    };
  }

  if (remedy) {
    return {
      ...base,
      tone: "note",
      headline: remedy === "pull" ? "Newer than this checkout" : "History too shallow to judge",
      reason: sentences(remedyReason(remedy, input.refs, input.lag, input.placement), instruction),
      recommended: null,
      alternates: [],
    };
  }

  if (input.lag.kind === "unknown" && RECOVERY_CAUSES.has(input.lag.cause)) {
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
      reason: sentences(
        `Drift could not compare every citation against the current tree.`,
        churn(input.lag),
        `Revalidating re-captures the evidence without rewriting the prose.`,
      ),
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
    if (input.lag.kind === "unknown") {
      // No Lag this checkout can count, and none a Revalidation would bring
      // back: Lag's own words say why, in place of the churn clause.
      return {
        ...base,
        tone: "none",
        headline: "Up to date",
        reason: sentences(changed ? `${changed}.` : "Every citation matches.", input.lag.reason),
        recommended: null,
        alternates: others(null),
      };
    }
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
        ? sentences(
            `${drifted} of ${total} citation${total === 1 ? "" : "s"} drifted ` +
              `(${percent(staleRatio)}, at or above this wiki's ${percent(thresholds.staleRatio)} ` +
              `threshold), so an anchored edit would be patching most of the Page.`,
            churn(input.lag),
          )
        : `Only ${drifted} of ${total} citation${total === 1 ? "" : "s"} drifted, but ` +
          `${formatLag(input.lag)} touched the files this Page cites — past this wiki's ` +
          `threshold of ${thresholds.lag}. Heavy surrounding churn usually means missing ` +
          `material rather than wrong material.`,
      recommended: "regenerate",
      alternates: others("regenerate"),
    };
  }

  if (!refreshable) {
    // Few citations changed, but Drift could not compare some of the others,
    // and Page refresh refuses a Page it cannot fully compare, since it could
    // not tell what else moved. Regeneration rebuilds from the current code.
    const unchecked = input.refs.filter((ref) => ref.status === "unknown").length;
    return {
      ...base,
      tone: "warning",
      headline: "A little behind",
      reason: sentences(
        `${drifted} of ${total} citation${total === 1 ? "" : "s"} changed (${percent(staleRatio)}).`,
        churn(input.lag),
        `${unchecked} other${unchecked === 1 ? "" : "s"} could not be checked, and an anchored ` +
          `Refresh runs only on a Page whose every citation was compared, so regenerating is ` +
          `what brings it up to date.`,
      ),
      recommended: "regenerate",
      alternates: others("regenerate"),
    };
  }

  return {
    ...base,
    tone: "warning",
    headline: "A little behind",
    reason: sentences(
      `${drifted} of ${total} citation${total === 1 ? "" : "s"} changed (${percent(staleRatio)}).`,
      churn(input.lag),
      `Every cited symbol still resolves, so an anchored Refresh can patch just what moved.`,
    ),
    recommended: "refresh",
    alternates: others("refresh"),
  };
}

/**
 * Why a Page read in a clone that failed the `code.root` check can be neither
 * judged nor written from it, and what fixes it. Worded for both ways to fail
 * it, another repository and an unusable recorded value, and with no path in
 * it: the one configuration error, which the strip, the dashboard header and
 * get_page's notice print, says which and where, while this reason also
 * reaches the reader's banner and every dashboard row, which do not.
 */
const WRONG_REPOSITORY_REASON =
  "This clone failed the wiki's code.root check, so it is not known to be the code " +
  "repository this Page documents: its citations were compared with code that may not " +
  "be the Page's own, and every write from this clone is refused. Before acting on this " +
  `Page, ${retargetFix("that repository")}, or correct code.root in the wiki's policy.json.`;

/**
 * Why this checkout cannot judge the Page, before the remedy's own words.
 * Under pull, the citations placement held out of the comparison are counted,
 * so the reader knows how much of the Page went unread; a Page citing nothing
 * has none to count.
 *
 * Under fetch full history, what the shallow clone could not place is not
 * always the Page anchor. When Lag still counted, the anchor was found on the
 * basis line, so the value past the boundary is a Location commit, or the
 * anchor's containment in a HEAD off that line. The reason then names what
 * cannot be judged, this checkout against that evidence, and never claims
 * that the Lag the same verdict carries cannot be judged. When no evidence
 * value is past the boundary, the remedy is the clone's own: a shallow Wiki
 * repository clone cannot verify `code.root` (ADR-0059:27), and the reason
 * says that instead of blaming the Page's evidence.
 */
function remedyReason(
  remedy: Exclude<CheckoutRemedy, "fetch-then-confirm">,
  refs: readonly { notCompared?: NotCompared }[],
  lag: PageLag,
  placement: PagePlacementSummary,
): string {
  if (remedy === "fetch-full-history" && placement.shallow.length === 0) {
    return (
      "This clone is shallow, so it cannot verify that it is the code repository this wiki " +
      "records (code.root), and nothing written from it could be checked against that code."
    );
  }
  if (remedy === "fetch-full-history") {
    return lag.kind === "known"
      ? "This clone is shallow, and some of this Page's evidence lies past the history it holds, " +
          "so whether this checkout predates that evidence cannot be judged here."
      : "This clone is shallow, and this Page's evidence lies past the history it holds, " +
          "so how far behind trunk the Page is cannot be judged here.";
  }
  const why =
    "holds evidence newer than this checkout, whose working tree predates the code it describes";
  const held = refs.filter((ref) => ref.notCompared).length;
  if (held === 0) return `This Page ${why}.`;
  return (
    `${held} of ${refs.length} citation${refs.length === 1 ? "" : "s"} ` +
    `${held === 1 ? "was" : "were"} not compared, because this Page ${why}.`
  );
}

/**
 * Why a Page holding evidence this clone lacks cannot be judged, before the
 * remedy's own words. Its citations were compared as usual, since an absent
 * value is newer than nothing this clone holds; what cannot be judged is
 * whether a stamp from this checkout would move the Page's evidence backward.
 * Only a wiki repository's absent values reach it: in a shape CodeWiki could
 * not settle they read off-line, since no write there could complete
 * fetch-then-confirm (Placement's `undecided`).
 */
function missingReason(missing: readonly string[]): string {
  const one = missing.length === 1;
  return (
    `This Page holds evidence this clone of the code repository does not have ` +
    `(${missing.join(", ")}). Nothing shows the wiki is part of this clone, so ` +
    `${one ? "it" : "they"} may simply be newer than the clone's last fetch, and a write ` +
    `from this checkout could move the Page's evidence backward.`
  );
}

/** The Lag half of a sentence, as its own clause; empty when Lag is unknown. */
function churn(lag: PageLag): string {
  if (lag.kind === "unknown") return "";
  return lag.commits === 0
    ? "No trunk commit has touched a cited file since."
    : `Trunk has moved on by ${formatLag(lag)}.`;
}

function percent(ratio: number): string {
  return `${Math.round(ratio * 100)}%`;
}
