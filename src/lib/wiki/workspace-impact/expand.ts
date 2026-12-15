import type { ImpactAnalysis } from "./analysis";
import { briefTarget, describeEvidence, wireBytes } from "./hint";
import {
  DEFAULT_EXPANSION_BYTES, EXPANSION_SECTIONS, IMPACT_HINT_VERSION,
  type ImpactExpandRequest, type ImpactExpansion, type ImpactHint,
} from "./hint-schema";
import { variedPaths } from "./render";
import type { ImpactEvidence, ImpactItem, ImpactLocation } from "./schema";

function expandEvidence(
  row: ImpactEvidence, result: ImpactExpansion, members: ImpactAnalysis["result"]["members"],
): ImpactExpansion["evidence"][number] {
  const target = (value: ImpactEvidence["to"]) => briefTarget(value, members);
  const location = ({ memberId, path, symbol, lines, basis, commit }: ImpactLocation) =>
    ({ member: members.findIndex(m => m.id === memberId), path, symbol, lines, basis, commit });
  return {
    ...describeEvidence(row), from: row.from && target(row.from), to: target(row.to),
    ...(result.include.includes("sourceAnchors") && {
      locations: row.locations.map(location), tests: row.tests.map(location), symbols: row.symbols,
    }),
    ...(result.include.includes("freshness") && { capture: row.capture }),
  };
}

export function fitExpansion(
  { graph, result: { members } }: ImpactAnalysis, hint: ImpactHint, selected: Map<string, ImpactItem>, request: ImpactExpandRequest,
) {
  const max = request.maxResponseBytes ?? DEFAULT_EXPANSION_BYTES;
  const include = EXPANSION_SECTIONS.filter(section => !request.include || request.include.includes(section));
  const withPaths = include.includes("relationshipPaths");
  const order = new Map(hint.candidates.map(({ id }, i) => [id, i]));
  const groups = [...selected].sort(([a], [b]) => order.get(a)! - order.get(b)!).map(([id, item]) =>
    ({ id, paths: variedPaths(item.paths, graph.evidence) }));
  const paths = groups.flatMap(group => group.paths);
  const ids = new Set(paths.flat());
  const result: ImpactExpansion = {
    version: IMPACT_HINT_VERSION, selected: "expand", include, context: hint.context, status: hint.status,
    members: hint.members, origin: hint.origin, basis: hint.basis, gaps: hint.gaps, next: hint.next,
    hintOmitted: hint.omitted, items: [], evidence: [],
    omitted: { candidates: groups.length, paths: paths.length, evidence: ids.size, unknown: hint.omitted.unknown },
  };
  if (wireBytes(result) > max) {
    return {
      ...result, status: "unavailable" as const, context: null, overflow: true as const,
      members: [], origin: null, basis: null,
      gaps: [{ stage: "detail" as const, status: "truncated" as const, code: "safety-metadata-overflow" }],
      omitted: { ...result.omitted, unknown: true },
      next: { search: [], verify: ["search-authorized-source", "report-unresolved-scope"], traceDownstream: true as const },
    };
  }
  // One whole path per target per round. A byte refusal must leave neither
  // dangling indexes nor evidence charged to a path that did not fit.
  const indexes = new Map<string, number>();
  const projected = new Map<string, ImpactExpansion["evidence"][number]>();
  for (let round = 0; groups.some(group => round < group.paths.length); round++) {
    for (const group of groups) {
      const path = group.paths[round];
      if (!path) continue;
      const at = result.items.findIndex(item => item.id === group.id);
      const previous = result.items[at];
      const extra = [...new Set(path.filter(id => !indexes.has(id)))];
      for (const id of extra) {
        indexes.set(id, result.evidence.length);
        if (!projected.has(id)) projected.set(id, expandEvidence(graph.evidence.get(id)!, result, members));
        result.evidence.push(projected.get(id)!);
      }
      const refs = path.map(id => indexes.get(id)!);
      const item = {
        id: group.id, evidence: [...new Set([...(previous?.evidence ?? []), ...refs])],
        ...(withPaths && { paths: [...(previous?.paths ?? []), refs] }),
      };
      if (previous) result.items[at] = item;
      else result.items.push(item);
      if (wireBytes(result) > max) {
        if (previous) result.items[at] = previous;
        else result.items.pop();
        for (const id of extra) indexes.delete(id);
        result.evidence.length -= extra.length;
        continue;
      }
      result.omitted.paths--;
      result.omitted.candidates = groups.length - result.items.length;
      result.omitted.evidence = ids.size - result.evidence.length;
    }
  }
  if (result.status === "bounded" && result.omitted.paths) result.status = "partial";
  return result;
}
