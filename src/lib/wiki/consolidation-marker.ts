/**
 * The accumulation marker for Consolidation (ADR-0015): the total Page count
 * at the last consolidation and when it happened. "Pages added since" is the
 * current count minus `pageCount`, which drives the on-open "time to
 * consolidate" prompt. Machine-local and per-user, kept in the per-project
 * state beside the registry, so relocating the wiki never touches it
 * (ADR-0023).
 */

import {
  readProjectState,
  updateProjectState,
  type ProjectStateSlot,
} from "@/lib/projects/project-state";

export type ConsolidationMarker = {
  pageCount: number;
  /** ISO-8601 timestamp of the last consolidation. */
  at: string;
};

function marker(pageCount: unknown, at: unknown): ConsolidationMarker | undefined {
  return typeof pageCount === "number" && Number.isFinite(pageCount) && typeof at === "string"
    ? { pageCount, at }
    : undefined;
}

const MARKER: ProjectStateSlot<ConsolidationMarker> = {
  name: "consolidation",
  parse: (raw) => {
    const value = raw as Partial<ConsolidationMarker> | null;
    return value && typeof value === "object" ? marker(value.pageCount, value.at) : undefined;
  },
  legacy: {
    fields: ["lastConsolidatedPageCount", "lastConsolidatedAt"],
    read: (fields) => marker(fields.lastConsolidatedPageCount, fields.lastConsolidatedAt),
  },
};

/** The project's marker, or `null` before its first consolidation. */
export async function readConsolidationMarker(
  path: string,
): Promise<ConsolidationMarker | null> {
  return (await readProjectState(path, MARKER)) ?? null;
}

/**
 * Advance the project's marker to `pageCount` and stamp the time. Throws if
 * the project isn't registered.
 */
export async function markConsolidated(
  path: string,
  pageCount: number,
): Promise<ConsolidationMarker> {
  return updateProjectState(path, MARKER, () => ({
    pageCount,
    at: new Date().toISOString(),
  }));
}
