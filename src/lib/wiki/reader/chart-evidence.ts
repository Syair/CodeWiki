/**
 * How a State chart's transitions and states read against their evidence.
 *
 * A transition's `evidenceKeys` name Citations on its owner Page, and the
 * owner Page's Drift already judges each of those References. This module
 * only reads that judgment onto the chart: no second evidence store, no
 * Agent, and nothing the chart says of itself. A transition reads the worst
 * of its keys; a state reads the worst Stale or Broken transition that
 * leaves or enters it. A key the Page's verdict does not hold claims nothing,
 * so a transition with no judged key has no evidence, which is never Fresh.
 *
 * Free of Node imports: the diagram builder and the view both read it.
 */

import type { RefDrift, RefStatus } from "@/lib/drift/classify";
import { referenceUnitKey } from "@/lib/wiki/page/schema";
import type { StateChartModel } from "@/lib/wiki/page/state-chart";

/** What a transition's evidence reads; `none` when no key of it was judged. */
export type TransitionEvidenceStatus = RefStatus | "none";

/** A mark the diagram and the lists show: only evidence that moved is marked. */
export type ChartMark = "stale" | "broken";

export type KeyEvidence = {
  key: string;
  /** Null when the owner Page's verdict holds no Reference with this key. */
  status: RefStatus | null;
  reason: string | null;
};

export type TransitionEvidence = { status: TransitionEvidenceStatus; keys: KeyEvidence[] };

export type ChartEvidence = {
  /** The owner Page's own Drift state. */
  pageState: RefStatus;
  transitions: Record<string, TransitionEvidence>;
  /** The states a Stale or Broken transition leaves or enters, with the worst of them. */
  states: Record<string, ChartMark>;
  /** The transitions marked Stale or Broken, in the chart's order. */
  marked: string[];
};

const RANK: Record<RefStatus, number> = { fresh: 0, unknown: 1, stale: 2, broken: 3 };

function worst(statuses: readonly RefStatus[]): RefStatus | null {
  return statuses.reduce<RefStatus | null>(
    (found, status) => (found === null || RANK[status] > RANK[found] ? status : found),
    null,
  );
}

export function isChartMark(status: TransitionEvidenceStatus | undefined): status is ChartMark {
  return status === "stale" || status === "broken";
}

/** Read the owner Page's verdict, `refs` and `pageState`, onto `model`. */
export function chartEvidence(
  model: StateChartModel,
  page: { state: RefStatus; refs: readonly Pick<RefDrift, "ref" | "status" | "reason">[] },
): ChartEvidence {
  const byKey = new Map(page.refs.map((entry) => [referenceUnitKey(entry.ref), entry]));
  const transitions: ChartEvidence["transitions"] = {};
  const states: ChartEvidence["states"] = {};
  const marked: string[] = [];

  for (const transition of model.transitions) {
    const keys = transition.evidenceKeys.map((key): KeyEvidence => {
      const judged = byKey.get(key);
      return { key, status: judged?.status ?? null, reason: judged?.reason ?? null };
    });
    const status = worst(keys.flatMap((entry) => (entry.status ? [entry.status] : []))) ?? "none";
    transitions[transition.id] = { status, keys };
    if (!isChartMark(status)) continue;
    marked.push(transition.id);
    for (const stateId of [transition.from, transition.to]) {
      const held = states[stateId];
      if (!held || RANK[status] > RANK[held]) states[stateId] = status;
    }
  }
  return { pageState: page.state, transitions, states, marked };
}
