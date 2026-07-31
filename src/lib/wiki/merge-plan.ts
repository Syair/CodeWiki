/**
 * Deterministic pre-merge (COD-108): everything about merge that is *exact* —
 * identity validation, duplicate grouping, Handoff joining, existing-Page
 * overlap, partitioning into independent ambiguity components — happens here,
 * in code, before any Agent is consulted. `merge-run.ts` then either completes
 * the merge mechanically (zero Agent calls) or sends ONLY the ambiguous
 * components to one bounded, no-repository semantic pass.
 *
 * This module is pure and Agent-free — the same determinism boundary ADR-0031
 * draws for `planning-slices.ts`. Same inputs → identical plan, identical
 * ordering.
 */

import type { CandidateReference } from "./outline-schema";
import type { PageType } from "./schema";
import type { ScoutCandidate, ScoutHandoff, ScoutResult } from "./scout-run";
import type { PlanningSlice } from "./planning-slices";
import type { RoutingMap } from "./routing-map";
import { findDuplicate } from "./expand";

/* ------------------------------------------------------------------------ */
/* Identity helpers                                                          */
/* ------------------------------------------------------------------------ */

/** Exact-title identity: case, surrounding and repeated whitespace ignored. */
export function normalizeTitle(title: string): string {
  return title.trim().toLowerCase().replace(/\s+/g, " ");
}

/** Canonical serialization of one reference — the equality key the semantic
 * step is validated against (it may reuse these, never mint new ones). */
export function canonicalReference(ref: CandidateReference): string {
  switch (ref.kind) {
    case "file":
      return JSON.stringify({ kind: "file", path: ref.path });
    case "symbol":
      return JSON.stringify({ kind: "symbol", path: ref.path, symbol: ref.symbol });
    case "lines":
      return JSON.stringify({ kind: "lines", path: ref.path, lines: ref.lines });
  }
}

/* ------------------------------------------------------------------------ */
/* Handoff joining (moved here from merge-run — it is exact work)            */
/* ------------------------------------------------------------------------ */

export type JoinedHandoff = {
  key: string;
  kind: ScoutHandoff["kind"];
  emitters: string[];
  consumers: string[];
};

/** Internal provenance identity. Human-facing prompts keep showing the raw
 * endpoint key, while evidence aggregation must also preserve its kind. */
export function handoffIdentity(kind: ScoutHandoff["kind"], key: string): string {
  return `${kind}\u0000${key}`;
}

/** Handoff pairs the scouts reported that *match* (emit ↔ consume, same key). */
export function joinableHandoffs(scouts: readonly ScoutResult[]): JoinedHandoff[] {
  type Agg = { kind: ScoutHandoff["kind"]; emitters: Set<string>; consumers: Set<string> };
  const byKey = new Map<string, Agg>();
  for (const s of scouts) {
    for (const h of s.handoffs) {
      const identity = handoffIdentity(h.kind, h.key);
      const agg =
        byKey.get(identity) ??
        byKey
          .set(identity, { kind: h.kind, emitters: new Set(), consumers: new Set() })
          .get(identity)!;
      (h.direction === "emit" ? agg.emitters : agg.consumers).add(s.sliceId);
    }
  }
  // A joinable handoff has at least one emitter AND one consumer, from
  // *different* slices — that is a real crossing, not a slice talking to itself.
  return [...byKey.entries()]
    .map(([identity, a]) => ({
      key: identity.slice(identity.indexOf("\u0000") + 1),
      kind: a.kind,
      emitters: [...a.emitters].sort(),
      consumers: [...a.consumers].sort(),
    }))
    .filter((h) => {
      const combined = new Set([...h.emitters, ...h.consumers]);
      return h.emitters.length > 0 && h.consumers.length > 0 && combined.size > 1;
    })
    .sort((a, b) => a.key.localeCompare(b.key));
}

/* ------------------------------------------------------------------------ */
/* Plan types                                                                */
/* ------------------------------------------------------------------------ */

/** One mechanically-final merged page: exact duplicates combined, sources
 * attributed, ready for evidence aggregation with no Agent involvement. */
export type MergedDraft = {
  title: string;
  type: PageType;
  purpose: string;
  topic: string;
  candidate_references: CandidateReference[];
  source_candidate_ids: string[];
  source_handoff_keys: string[];
  /** Distinct seed gaps addressed — the deterministic ranking signal. */
  uniqueGaps: number;
};

/** A candidate tagged with the slice it came from, for prompt labeling. */
export type CandidateEntry = {
  sliceId: string;
  areaTitles: string[];
  candidate: ScoutCandidate;
};

/**
 * One independent ambiguity the semantic step must decide — isolated so one
 * ambiguous title never widens the whole merge prompt:
 *
 *   - `alias`: same-type candidates with different titles but overlapping
 *     evidence (shared gaps or reference paths), or a title collision across
 *     types. The Agent decides merge vs keep-separate.
 *   - `handoff`: an exactly-joined emit/consume key. Joining the *key* is
 *     mechanical; whether it becomes a cross-Area Flow page, and what that
 *     page says, is semantic. Related candidates from the joined slices ride
 *     along as citable context.
 */
export type AmbiguityComponent =
  | { kind: "alias"; entries: CandidateEntry[] }
  | { kind: "handoff"; join: JoinedHandoff; related: CandidateEntry[] };

export type MergePlan = {
  /** Mechanically resolved pages (deterministic order applied in merge-run). */
  resolved: MergedDraft[];
  /** Independent ambiguities for the (single, bounded) semantic pass. */
  components: AmbiguityComponent[];
  /** All exact joins, for evidence aggregation. */
  joins: JoinedHandoff[];
  /** The only candidate ids the semantic output may cite. */
  allowedCandidateIds: string[];
  /** The only handoff keys the semantic output may cite. */
  allowedHandoffKeys: string[];
  /** Canonical forms of the only references the semantic output may carry. */
  allowedReferences: string[];
};

export type PlanMergeOutcome =
  | { ok: true; plan: MergePlan }
  | { ok: false; errors: string[] };

/* ------------------------------------------------------------------------ */
/* Validation                                                                */
/* ------------------------------------------------------------------------ */

/**
 * Identity validation over the scout evidence. Unknown or colliding identity
 * fields fail the merge loudly — they are never silently accepted, because
 * every later exact step keys on them.
 */
export function validateScoutEvidence(
  scouts: readonly ScoutResult[],
  slices?: readonly PlanningSlice[],
): string[] {
  const errors: string[] = [];
  const sliceIds = new Set<string>();
  const candidateIds = new Set<string>();
  const expectedSlices = slices ? new Map(slices.map((slice) => [slice.id, slice])) : null;
  for (const scout of scouts) {
    if (!scout.sliceId.trim()) {
      errors.push("A scout result has an empty slice id.");
      continue;
    }
    if (sliceIds.has(scout.sliceId)) {
      errors.push(`Duplicate scout slice id "${scout.sliceId}".`);
    }
    sliceIds.add(scout.sliceId);
    const expectedSlice = expectedSlices?.get(scout.sliceId);
    if (expectedSlices && !expectedSlice) {
      errors.push(`Scout result has unknown slice id "${scout.sliceId}".`);
    }
    const allowedReferencePaths = expectedSlice
      ? new Set([...expectedSlice.seedGaps, ...expectedSlice.contextFiles])
      : null;
    for (const candidate of scout.candidates) {
      if (!candidate.candidateId.trim()) {
        errors.push(`Slice "${scout.sliceId}" has a candidate with an empty id.`);
        continue;
      }
      if (candidateIds.has(candidate.candidateId)) {
        errors.push(`Duplicate candidate id "${candidate.candidateId}".`);
      }
      candidateIds.add(candidate.candidateId);
      if (allowedReferencePaths) {
        for (const reference of candidate.candidate_references) {
          if (!allowedReferencePaths.has(reference.path)) {
            errors.push(
              `Candidate "${candidate.candidateId}" references "${reference.path}" outside its Planning slice "${scout.sliceId}".`,
            );
          }
        }
      }
    }
    for (const handoff of scout.handoffs) {
      if (!handoff.key.trim()) {
        errors.push(`Slice "${scout.sliceId}" reported a handoff with an empty key.`);
      }
    }
  }
  return errors;
}

/* ------------------------------------------------------------------------ */
/* Plan                                                                      */
/* ------------------------------------------------------------------------ */

/** Conservatively retain one exact-identity candidate group without semantic
 * synthesis. Exported for merge-run's bounded fallback when an ambiguity is
 * deferred to a later Planning batch. */
export function draftFromGroup(entries: CandidateEntry[]): MergedDraft {
  // Representative: the candidate addressing the most gaps; stable id on ties.
  const representative = [...entries].sort(
    (a, b) =>
      b.candidate.seed_gaps_addressed.length - a.candidate.seed_gaps_addressed.length ||
      a.candidate.candidateId.localeCompare(b.candidate.candidateId),
  )[0].candidate;
  const refs = new Map<string, CandidateReference>();
  const gaps = new Set<string>();
  for (const { candidate } of entries) {
    for (const ref of candidate.candidate_references) {
      refs.set(canonicalReference(ref), ref);
    }
    for (const gap of candidate.seed_gaps_addressed) gaps.add(gap);
  }
  return {
    title: representative.title,
    type: representative.type,
    purpose: representative.purpose,
    topic: representative.topic,
    candidate_references: [...refs.keys()].sort().map((key) => refs.get(key)!),
    source_candidate_ids: entries.map((e) => e.candidate.candidateId).sort(),
    source_handoff_keys: [],
    uniqueGaps: gaps.size,
  };
}

/**
 * The deterministic pre-merge. Validates identity, removes exact overlap with
 * existing Pages, merges exact duplicates, joins exact Handoff keys, and
 * partitions what remains into independent ambiguity components.
 *
 * Exact-duplicate identity is typed and normalized: same page `type` plus the
 * same {@link normalizeTitle} — never fuzzy. Two same-type groups whose
 * evidence overlaps (a shared seed gap or reference path), or any two groups
 * colliding on normalized title alone, are *related but not identical*: an
 * ambiguity component for the semantic pass.
 */
export function planMerge(input: {
  scouts: readonly ScoutResult[];
  existingMap?: RoutingMap;
  slices?: readonly PlanningSlice[];
}): PlanMergeOutcome {
  const errors = validateScoutEvidence(input.scouts, input.slices);
  if (errors.length) return { ok: false, errors };

  /* Exact overlap with existing Pages: the same duplicate test the final
     filter applies (additive-only planning is unchanged) — applied up front
     so overlapping candidates never reach a prompt. */
  const entries: CandidateEntry[] = input.scouts.flatMap((scout) =>
    scout.candidates
      .filter(
        (candidate) =>
          !input.existingMap || !findDuplicate(input.existingMap, candidate.title),
      )
      .map((candidate) => ({
        sliceId: scout.sliceId,
        areaTitles: scout.areaTitles,
        candidate,
      })),
  );

  /* Exact duplicate groups: type + normalized title. */
  const groups = new Map<string, CandidateEntry[]>();
  for (const entry of entries) {
    const key = `${entry.candidate.type}::${normalizeTitle(entry.candidate.title)}`;
    (groups.get(key) ?? groups.set(key, []).get(key)!).push(entry);
  }
  const groupKeys = [...groups.keys()].sort();

  /* Ambiguity graph over groups: related when same-type evidence overlaps
     (shared gap or reference path) or normalized titles collide across types. */
  const featureOwners = new Map<string, string[]>(); // feature → group keys
  const note = (feature: string, key: string) => {
    (featureOwners.get(feature) ?? featureOwners.set(feature, []).get(feature)!).push(key);
  };
  for (const key of groupKeys) {
    const [type] = key.split("::");
    const title = key.slice(type.length + 2);
    note(`title::${title}`, key);
    for (const { candidate } of groups.get(key)!) {
      for (const gap of candidate.seed_gaps_addressed) note(`${type}::gap::${gap}`, key);
      for (const ref of candidate.candidate_references) note(`${type}::ref::${ref.path}`, key);
    }
  }
  const parent = new Map<string, string>(groupKeys.map((key) => [key, key]));
  const find = (key: string): string => {
    let root = key;
    while (parent.get(root) !== root) root = parent.get(root)!;
    parent.set(key, root);
    return root;
  };
  const union = (a: string, b: string) => {
    const [ra, rb] = [find(a), find(b)].sort();
    parent.set(rb, ra);
  };
  for (const owners of featureOwners.values()) {
    const distinct = [...new Set(owners)];
    for (let i = 1; i < distinct.length; i++) union(distinct[0], distinct[i]);
  }
  const componentsByRoot = new Map<string, string[]>();
  for (const key of groupKeys) {
    const root = find(key);
    (componentsByRoot.get(root) ?? componentsByRoot.set(root, []).get(root)!).push(key);
  }

  const resolved: MergedDraft[] = [];
  const components: AmbiguityComponent[] = [];
  for (const root of [...componentsByRoot.keys()].sort()) {
    const keys = componentsByRoot.get(root)!;
    if (keys.length === 1) {
      resolved.push(draftFromGroup(groups.get(keys[0])!));
    } else {
      const componentEntries = keys
        .flatMap((key) => groups.get(key)!)
        .sort((a, b) => a.candidate.candidateId.localeCompare(b.candidate.candidateId));
      components.push({ kind: "alias", entries: componentEntries });
    }
  }

  /* Exact Handoff joins. The join itself is mechanical; page synthesis from a
     join is semantic, so each join is its own independent component with the
     joined slices' candidates as citable context. */
  const joins = joinableHandoffs(input.scouts);
  const entriesBySlice = new Map<string, CandidateEntry[]>();
  for (const entry of entries) {
    (entriesBySlice.get(entry.sliceId) ?? entriesBySlice.set(entry.sliceId, []).get(entry.sliceId)!).push(
      entry,
    );
  }
  for (const join of joins) {
    const related = [...new Set([...join.emitters, ...join.consumers])]
      .sort()
      .flatMap((sliceId) => entriesBySlice.get(sliceId) ?? [])
      .sort((a, b) => a.candidate.candidateId.localeCompare(b.candidate.candidateId));
    components.push({ kind: "handoff", join, related });
  }

  const componentEntries = components.flatMap((component) =>
    component.kind === "alias" ? component.entries : component.related,
  );
  return {
    ok: true,
    plan: {
      resolved,
      components,
      joins,
      allowedCandidateIds: [
        ...new Set(componentEntries.map((entry) => entry.candidate.candidateId)),
      ].sort(),
      allowedHandoffKeys: joins.map((join) => join.key).sort(),
      allowedReferences: [
        ...new Set(
          componentEntries.flatMap((entry) =>
            entry.candidate.candidate_references.map(canonicalReference),
          ),
        ),
      ].sort(),
    },
  };
}
