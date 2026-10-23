import type { Reference } from "@/lib/wiki/page/schema";

/** Recover an Area's mechanically claimed source files from its overview citations. */
export function areaFilesFromReferences(refs: readonly Reference[]): string[] {
  return [...new Set(refs.map((reference) => reference.path).filter(Boolean))].sort();
}
