import type { Reference } from "@/lib/wiki/page/schema";

/**
 * Build the mechanically-owned whole-file references for an Area's jurisdiction.
 * Paths are de-duplicated and sorted so structural writes remain deterministic.
 */
export function fileReferences(
  files: readonly string[],
): Extract<Reference, { kind: "file" }>[] {
  return [...new Set(files)]
    .sort()
    .map((path) => ({ kind: "file" as const, path }));
}

/**
 * Add a full-file jurisdiction set without discarding references authored by
 * the Agent. A path already cited by the body remains in its original shape;
 * the Area ledger only fills paths the Agent omitted.
 */
export function mergeFileReferences(
  existing: readonly Reference[],
  files: readonly string[],
): Reference[] {
  const references = [...existing];
  const paths = new Set(references.map((reference) => reference.path));
  for (const reference of fileReferences(files)) {
    if (paths.has(reference.path)) continue;
    references.push(reference);
    paths.add(reference.path);
  }
  return references;
}
