/**
 * What changed in one State chart between two versions of its owner Page, by
 * state id and transition id: the review of a chart update reads this rather
 * than the lines of the model, where a moved line and a changed one look the
 * same.
 *
 * Free of Node imports, so a review screen can build one.
 */

import type { StateChartModel } from "./state-chart";

/** One state or transition the change touches, and for a changed one, which of its fields. */
export type StateChartPartChange =
  | { id: string; change: "added" | "removed" }
  | { id: string; change: "changed"; fields: string[] };

export type StateChartDiff = {
  chartId: string;
  /** The chart's own fields that changed (task, actor, scope, initial, …); empty for a new chart. */
  fields: string[];
  states: StateChartPartChange[];
  transitions: StateChartPartChange[];
};

/** Equal as JSON data, whatever order an author wrote the keys in. */
function sameData(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((item, at) => sameData(item, b[at]));
  }
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  return [...keys].every((key) => sameData((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]));
}

const PART_FIELDS = new Set(["states", "transitions", "version", "id"]);

function changedFields<T extends object>(before: T, after: T, skip: ReadonlySet<string> = new Set()): string[] {
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  return [...keys].filter(
    (key) => !skip.has(key) && !sameData(before[key as keyof T], after[key as keyof T]),
  );
}

function diffParts<T extends { id: string }>(before: readonly T[], after: readonly T[]): StateChartPartChange[] {
  const old = new Map(before.map((part) => [part.id, part]));
  const now = new Map(after.map((part) => [part.id, part]));
  const changes: StateChartPartChange[] = [];
  // In the order a reader meets them: the chart as it will be, then what it loses.
  for (const part of after) {
    const prior = old.get(part.id);
    if (!prior) changes.push({ id: part.id, change: "added" });
    else {
      const fields = changedFields(prior, part);
      if (fields.length > 0) changes.push({ id: part.id, change: "changed", fields });
    }
  }
  for (const part of before) if (!now.has(part.id)) changes.push({ id: part.id, change: "removed" });
  return changes;
}

/** The change from `before` to `after`; a null `before` is a chart the Page did not hold. */
export function diffStateChart(before: StateChartModel | null, after: StateChartModel): StateChartDiff {
  return {
    chartId: after.id,
    fields: before ? changedFields(before, after, PART_FIELDS) : [],
    states: diffParts(before?.states ?? [], after.states),
    transitions: diffParts(before?.transitions ?? [], after.transitions),
  };
}

/** Whether two models say the same, key order aside. */
export function sameStateChart(a: StateChartModel, b: StateChartModel): boolean {
  return sameData(a, b);
}

export function isUnchangedChart(diff: StateChartDiff): boolean {
  return diff.fields.length === 0 && diff.states.length === 0 && diff.transitions.length === 0;
}
