import { describe, expect, it } from "vitest";
import {
  mayConfirmMissingEvidence,
  mayFoldUpdateExisting,
  mayPersistPolicy,
  mayRepairAnchor,
  mayRevalidate,
  requiresCleanCitedPaths,
  type CallerAuthority,
} from "./caller-authority";

/**
 * ADR-0059, "Unattended runs and the CLI": the whole truth table, one row per
 * authority. The last row is a value no typed caller can pass (an untyped
 * caller's stale string), which every predicate must treat as the
 * least-trusted caller: authority fails closed.
 */
const TABLE: ReadonlyArray<{
  authority: CallerAuthority;
  persistPolicy: boolean;
  confirmMissing: boolean;
  foldUpdate: boolean;
  revalidate: boolean;
  repairAnchor: boolean;
  cleanCitedPaths: boolean;
}> = [
  {
    authority: "human",
    persistPolicy: true,
    confirmMissing: true,
    foldUpdate: true,
    revalidate: true,
    repairAnchor: true,
    cleanCitedPaths: false,
  },
  {
    authority: "direct",
    persistPolicy: true,
    confirmMissing: false,
    foldUpdate: true,
    revalidate: true,
    repairAnchor: true,
    cleanCitedPaths: false,
  },
  {
    authority: "unattended",
    persistPolicy: false,
    confirmMissing: false,
    foldUpdate: false,
    revalidate: false,
    repairAnchor: false,
    cleanCitedPaths: true,
  },
  {
    authority: "spawned" as CallerAuthority,
    persistPolicy: false,
    confirmMissing: false,
    foldUpdate: false,
    revalidate: false,
    repairAnchor: false,
    cleanCitedPaths: true,
  },
];

describe("caller authority predicates (ADR-0059)", () => {
  it.each(TABLE)("$authority", (row) => {
    expect({
      authority: row.authority,
      persistPolicy: mayPersistPolicy(row.authority),
      confirmMissing: mayConfirmMissingEvidence(row.authority),
      foldUpdate: mayFoldUpdateExisting(row.authority),
      revalidate: mayRevalidate(row.authority),
      repairAnchor: mayRepairAnchor(row.authority),
      cleanCitedPaths: requiresCleanCitedPaths(row.authority),
    }).toEqual(row);
  });
});
