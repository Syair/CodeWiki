import { describe, expect, it } from "vitest";
import {
  mayConfirmMissingEvidence,
  mayFoldUpdateExisting,
  mayMintProjectId,
  mayPersistPolicy,
  mayRepairAnchor,
  mayRevalidate,
  mayWriteFeatureMap,
  requiresCleanCitedPaths,
  type CallerAuthority,
} from "./caller-authority";

/**
 * Unattended runs and the CLI: the whole truth table, one row per authority. The last row is a value no typed caller can pass (an untyped
 * caller's stale string), which every predicate must treat as the
 * least-trusted caller: authority fails closed.
 */
const TABLE: ReadonlyArray<{
  authority: CallerAuthority;
  persistPolicy: boolean;
  mintProjectId: boolean;
  writeFeatureMap: boolean;
  confirmMissing: boolean;
  foldUpdate: boolean;
  revalidate: boolean;
  repairAnchor: boolean;
  cleanCitedPaths: boolean;
}> = [
  {
    authority: "human",
    persistPolicy: true,
    mintProjectId: true,
    writeFeatureMap: true,
    confirmMissing: true,
    foldUpdate: true,
    revalidate: true,
    repairAnchor: true,
    cleanCitedPaths: false,
  },
  {
    authority: "direct",
    persistPolicy: true,
    mintProjectId: true,
    writeFeatureMap: true,
    confirmMissing: false,
    foldUpdate: true,
    revalidate: true,
    repairAnchor: true,
    cleanCitedPaths: false,
  },
  {
    authority: "unattended",
    persistPolicy: false,
    mintProjectId: false,
    writeFeatureMap: false,
    confirmMissing: false,
    foldUpdate: false,
    revalidate: false,
    repairAnchor: false,
    cleanCitedPaths: true,
  },
  {
    authority: "spawned" as CallerAuthority,
    persistPolicy: false,
    mintProjectId: false,
    writeFeatureMap: false,
    confirmMissing: false,
    foldUpdate: false,
    revalidate: false,
    repairAnchor: false,
    cleanCitedPaths: true,
  },
];

describe("caller authority predicates", () => {
  it.each(TABLE)("$authority", (row) => {
    expect({
      authority: row.authority,
      persistPolicy: mayPersistPolicy(row.authority),
      mintProjectId: mayMintProjectId(row.authority),
      writeFeatureMap: mayWriteFeatureMap(row.authority),
      confirmMissing: mayConfirmMissingEvidence(row.authority),
      foldUpdate: mayFoldUpdateExisting(row.authority),
      revalidate: mayRevalidate(row.authority),
      repairAnchor: mayRepairAnchor(row.authority),
      cleanCitedPaths: requiresCleanCitedPaths(row.authority),
    }).toEqual(row);
  });
});
