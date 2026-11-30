/**
 * The **Package dependency** between two **Workspace** members: member A
 * depends on member B when a manifest of A names a package B publishes.
 * Each one keeps its evidence, the manifest line that says so.
 *
 * Read off the members' checkouts on every request and stored nowhere, like
 * the relations of a Feature map. A member whose manifests cannot be read is
 * a named gap and never fails the others; it is still a member, with no
 * dependency either way. App only, like everything that reads a Workspace.
 */

import { stat } from "node:fs/promises";
import type { ResolvedMember } from "@/lib/projects/workspaces";
import { memberName } from "./members";
import { readNpmManifests, type DeclaredDependency, type ManifestGap, type ManifestRead } from "./npm-manifests";

/** Why a member has no package dependencies to read. */
export type PackageGap = {
  kind: "not-registered" | "source-missing" | ManifestGap["kind"];
  message: string;
};

/** One member's packages, or the gap it is instead. */
export type MemberPackages = {
  identity: string;
  name: string;
  /** Package names the member publishes; empty under a gap. */
  publishes: string[];
  gap: PackageGap | null;
};

/** Member `from` depends on member `to`, with every manifest line that says so. */
export type PackageDependency = {
  from: string;
  to: string;
  /** In `from`'s manifest order; never empty. */
  evidence: DeclaredDependency[];
};

export type WorkspacePackageDependencies = {
  /** Every member, in the workspace's order. */
  members: MemberPackages[];
  /** Ordered by `from`, then `to`, in the workspace's order. */
  dependencies: PackageDependency[];
};

/** Reads one checkout's manifests; one per ecosystem, npm today. */
export type ManifestReader = (root: string) => Promise<ManifestRead>;

async function readMember(
  member: ResolvedMember,
  read: ManifestReader,
): Promise<{ packages: MemberPackages; dependsOn: DeclaredDependency[] }> {
  const base = { identity: member.identity, name: memberName(member) };
  if (!member.project) {
    const gap: PackageGap = { kind: "not-registered", message: `No longer a registered project: ${member.identity}` };
    return { packages: { ...base, publishes: [], gap }, dependsOn: [] };
  }
  const result = await read(member.project.path);
  if (!result.ok) {
    // The reader reports a missing root as "no manifest"; a source root that
    // is gone altogether is named as such, the way the member list names it.
    const gap: PackageGap =
      result.gap.kind === "no-manifest" && !(await exists(member.project.path))
        ? { kind: "source-missing", message: `Source root not found: ${member.project.path}` }
        : result.gap;
    return { packages: { ...base, publishes: [], gap }, dependsOn: [] };
  }
  return {
    packages: { ...base, publishes: result.manifests.publishes, gap: null },
    dependsOn: result.manifests.dependsOn,
  };
}

async function exists(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Every package dependency between the members. A dependency of a member on
 * a package it publishes itself is a link inside that member and no
 * dependency between two; a package two members publish links to each, as
 * the manifests alone cannot say which one is meant.
 */
export async function readPackageDependencies(
  members: readonly ResolvedMember[],
  read: ManifestReader = readNpmManifests,
): Promise<WorkspacePackageDependencies> {
  const readings = await Promise.all(members.map((member) => readMember(member, read)));
  const publishers = new Map<string, string[]>();
  for (const { packages } of readings) {
    for (const name of packages.publishes) {
      const list = publishers.get(name) ?? [];
      if (!list.includes(packages.identity)) list.push(packages.identity);
      publishers.set(name, list);
    }
  }

  const dependencies: PackageDependency[] = [];
  for (const { packages, dependsOn } of readings) {
    const byTarget = new Map<string, DeclaredDependency[]>();
    for (const declared of dependsOn) {
      for (const to of publishers.get(declared.packageName) ?? []) {
        if (to === packages.identity) continue;
        byTarget.set(to, [...(byTarget.get(to) ?? []), declared]);
      }
    }
    for (const { packages: target } of readings) {
      const evidence = byTarget.get(target.identity);
      if (evidence) dependencies.push({ from: packages.identity, to: target.identity, evidence });
    }
  }
  return { members: readings.map(({ packages }) => packages), dependencies };
}
