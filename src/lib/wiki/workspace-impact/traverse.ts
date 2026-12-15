import { setImmediate as nextTurn } from "node:timers/promises";
import { locationsOf, targetKey, type DirectPath, type ImpactStep } from "./evidence";
import type { ImpactCoverage, ImpactEvidence, ImpactItem, ImpactLimits, ImpactTarget } from "./schema";
import { compareText, digest } from "./snapshot";

type Visit = {
  target: ImpactTarget;
  path: ImpactEvidence[];
  depth: number;
  seen: Set<string>;
};

export async function traverseImpact(
  workspaceId: string, direct: readonly DirectPath[], relationships: readonly ImpactStep[],
  limits: ImpactLimits, signal: AbortSignal, coverage: ImpactCoverage[],
) {
  const evidence = new Map<string, ImpactEvidence>();
  const items = new Map<string, ImpactItem & { visits: Map<string, ImpactEvidence[]> }>();
  const omittedNodes = new Set<string>();
  const frontier: Visit[] = [];
  let paths = 0;
  let skippedPaths = 0;
  // Count only alternatives we reached before the bound. Descendants of
  // a refused step are unknown. Keep V1's narrower omittedNodes unchanged.
  const deniedTargets = new Set<string>();
  const deniedEvidence = new Set<string>();
  const deniedPaths = new Set<string>();
  function omit(key: string, ids: string[]) {
    // As with retained visits, uniqueness includes the whole path to this target.
    deniedPaths.add(JSON.stringify([key, ids]));
    deniedTargets.add(key);
    for (const id of ids) deniedEvidence.add(id);
  }

  function visit(current: Visit, terminal = false) {
    const key = targetKey(current.target);
    const pathIds = current.path.map(({ id }) => id);
    const pathKey = JSON.stringify(pathIds);
    let item = items.get(key);
    if (item?.visits.has(pathKey)) return;
    if (!item && items.size === limits.nodes) {
      omittedNodes.add(key);
      omit(key, pathIds);
      return;
    }
    if (paths === limits.paths) {
      if (item) item.omittedPaths++;
      else omittedNodes.add(key);
      skippedPaths++;
      omit(key, pathIds);
      return;
    }
    if (!item) {
      item = { id: "ii_" + digest([workspaceId, key]), target: current.target, reach: current.depth ? "expanded" : "direct",
        reason: current.path.at(-1)!.kind, paths: [], visits: new Map(), omittedPaths: 0, suggestedReads: [], suggestedTests: [] };
      items.set(key, item);
    }
    item.visits.set(pathKey, current.path);
    item.paths.push(pathIds);
    paths++;
    for (const entry of current.path) evidence.set(entry.id, entry);
    if (!terminal) frontier.push(current);
  }

  for (const row of [...direct].sort((a, b) => a.evidence.length - b.evidence.length ||
    compareText(targetKey(a.target), targetKey(b.target)) ||
    compareText(a.evidence.at(-1)!.id, b.evidence.at(-1)!.id))) {
    const { memberId, projectId } = row.target;
    const seen = new Set([targetKey(row.target), targetKey({ kind: "member", memberId, projectId })]);
    for (const evidence of row.evidence) {
      seen.add(targetKey(evidence.to));
      if (evidence.from) seen.add(targetKey(evidence.from));
    }
    visit({ target: row.target, path: row.evidence, depth: 0, seen });
  }
  const edges = new Map<string, ImpactStep[]>();
  const distinctSteps = new Map(relationships.map((step) => [step.evidence.id, step]));
  for (const step of [...distinctSteps.values()].sort((a, b) =>
    Number(!!a.terminal) - Number(!!b.terminal) || compareText(a.evidence.id, b.evidence.id))) {
    const key = targetKey(step.evidence.from!);
    const list = edges.get(key) ?? [];
    list.push(step);
    edges.set(key, list);
  }
  let examined = 0;
  let depthOmissions = 0;
  let edgeLimit = false;
  visits: for (let index = 0; index < frontier.length; index++) {
    if (index % 32 === 0) await nextTurn(undefined, { signal });
    const current = frontier[index];
    const { target } = current;
    const keys = [targetKey(target)];
    if (target.kind === "file" || target.kind === "symbol" || target.kind === "feature") {
      keys.push(targetKey({ ...target, kind: "member", path: undefined, symbol: undefined, featureId: undefined }));
    }
    for (const key of keys) for (const step of edges.get(key) ?? []) {
      if (examined === limits.edges) {
        edgeLimit = true;
        break visits;
      }
      examined++;
      const nextKey = targetKey(step.evidence.to);
      if (current.seen.has(nextKey)) continue;
      if (current.depth >= limits.depth) {
        depthOmissions++;
        omit(nextKey, [...current.path.map(row => row.id), step.evidence.id]);
        continue;
      }
      visit({
        target: step.evidence.to, path: [...current.path, step.evidence],
        depth: current.depth + 1, seen: new Set([...current.seen, nextKey]),
      }, step.terminal);
    }
  }
  if (edgeLimit) coverage.push({ stage: "traversal", status: "truncated", code: "edge-limit" });
  if (depthOmissions) coverage.push({ stage: "traversal", status: "truncated", code: "depth-limit", count: depthOmissions });
  if (skippedPaths) coverage.push({ stage: "traversal", status: "truncated", code: "path-limit", count: skippedPaths });
  if (omittedNodes.size) coverage.push({
    stage: "traversal", status: "truncated", code: "candidate-nodes-omitted", count: omittedNodes.size,
  });
  if (!edgeLimit && !depthOmissions && !skippedPaths && !omittedNodes.size) coverage.push({
    stage: "traversal", status: examined ? "searched" : "searched-without-matches", code: "reachable-typed-edges",
  });
  return {
    items: [...items.values()].map(({ visits, ...item }) => {
      const finalEdges = [...visits.values()].map((path) => path.at(-1)!);
      return { ...item, suggestedReads: locationsOf(finalEdges, "locations", 3), suggestedTests: locationsOf(finalEdges, "tests", 3) };
    }),
    evidence, omittedNodes: omittedNodes.size, examined,
    omitted: {
      candidates: [...deniedTargets].filter(key => !items.has(key)).length,
      evidence: [...deniedEvidence].filter(id => !evidence.has(id)).length,
      paths: deniedPaths.size,
    },
  };
}
