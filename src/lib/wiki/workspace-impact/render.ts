import { posix, win32 } from "node:path";
import { DEFAULT_EVIDENCE_CONFIG, selectEvidencePack } from "@/lib/evidence/pack";
import type { ImpactCoverage, ImpactEvidence, ImpactItem, WorkspaceImpactDetail, WorkspaceImpactSummary } from "./schema";
import { compareText } from "./snapshot";

const bytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value));
const MEMBER_LABEL_BYTES = 240;

function boundedLabel(name: string): string {
  if (bytes(name) <= MEMBER_LABEL_BYTES) return name;
  let label = "";
  let remaining = MEMBER_LABEL_BYTES - bytes("…");
  for (const character of name) {
    const cost = bytes(character) - 2;
    if (cost > remaining) break;
    remaining -= cost;
    label += character;
  }
  return label + "…";
}

export function safeMemberLabel(name: string): string | null {
  const label = name.trim().replace(/^["'`]/, "");
  return posix.isAbsolute(label) || win32.isAbsolute(label) || /^file:/i.test(label) ? null : boundedLabel(name);
}

export function orderedCoverage(coverage: readonly ImpactCoverage[]): ImpactCoverage[] {
  const rows = new Map<string, ImpactCoverage>();
  for (const row of coverage) {
    const { count, ...rest } = row;
    const key = JSON.stringify([row.stage, row.status, row.code, row.memberId, row.path]);
    const held = rows.get(key);
    rows.set(key, held ? { ...rest, count: (held.count ?? 1) + (count ?? 1) } : row);
  }
  return [...rows.values()].sort((a, b) =>
    Number(a.status.startsWith("searched")) - Number(b.status.startsWith("searched")) ||
    compareText(a.stage, b.stage) || compareText(a.code, b.code) ||
    compareText(a.memberId ?? "", b.memberId ?? "") || compareText(a.path ?? "", b.path ?? ""));
}

const pointer = ({ id, kind, from, to, freshness, review, effect, referenceMatch }: ImpactEvidence) => ({
  id, kind, ...(from && { from }), to, freshness, review, ...(effect && { effect }), ...(referenceMatch && { referenceMatch }),
});

export function variedPaths(paths: readonly string[][], evidence: ReadonlyMap<string, ImpactEvidence>): string[][] {
  const first = new Set<string>();
  const representatives: string[][] = [];
  const additional: string[][] = [];
  for (const path of paths) {
    const kind = evidence.get(path.at(-1)!)!.kind;
    (first.has(kind) ? additional : representatives).push(path);
    first.add(kind);
  }
  return [...representatives, ...additional];
}

export function fitSummary(
  summary: WorkspaceImpactSummary,
  items: readonly ImpactItem[],
  fullEvidence: ReadonlyMap<string, ImpactEvidence>,
): WorkspaceImpactSummary {
  const { limits } = summary;
  let clippedLabels = 0;
  const members = summary.members.map((member) => {
    const name = safeMemberLabel(member.name);
    if (name === null) return { ...member, name: member.id };
    if (name !== member.name) clippedLabels++;
    return { ...member, name };
  });
  const beforeProjection = summary;
  const refuse = (): WorkspaceImpactSummary => ({
    ...beforeProjection, analysisId: null, context: null, input: null, members: [], items: [], evidence: [],
    coverage: [{ stage: "summary", status: "truncated", code: "summary-envelope-byte-limit" }],
    omittedItems: beforeProjection.omittedItems + items.length,
  });
  const fixed: ImpactCoverage[] = clippedLabels ? [{
    stage: "summary", status: "truncated", code: "member-label-output-limit", count: clippedLabels,
  }] : [];
  const envelope = { ...summary, members, items: [], evidence: [], coverage: fixed };
  let remaining = limits.summaryBytes - bytes(envelope) - 300;
  if (remaining < 0) return refuse();
  const coverageAllowance = Math.max(0, Math.floor(remaining / 3));
  let coverageBytes = 0;
  let skippedCoverage = 0;
  const coverage = [...fixed, ...orderedCoverage(summary.coverage).filter((row) => {
    const cost = bytes(row) + 1;
    if (coverageBytes + cost > coverageAllowance) {
      skippedCoverage++;
      return false;
    }
    coverageBytes += cost;
    return true;
  })];
  summary = { ...envelope, coverage };
  remaining -= coverageBytes;
  if (skippedCoverage) coverage.push({ stage: "summary", status: "truncated", code: "coverage-output-limit", count: skippedCoverage });

  // EvidencePack provides stable candidate ranking. The wire-size gate below
  // charges shared pointers once and never includes a partial evidence record.
  const ranked = selectEvidencePack({
    task: { workflow: "workspace-impact", query: "" }, revision: { sha: null },
    candidates: items.map((item) => ({
      id: item.id, text: item.reason, kind: "file-window", location: {},
      provenance: item.reason, signals: { change: item.reach === "direct" ? 1 : 0.5 },
    })),
    config: {
      weights: { ...DEFAULT_EVIDENCE_CONFIG.weights, change: 1 },
      maxItems: items.length, budgetTokens: items.length * 32, overflow: "drop",
    },
  });
  const byId = new Map(items.map((item) => [item.id, item]));
  const projected = new Set<string>();
  let shortened = 0;
  for (const { id } of ranked.items) {
    if (summary.items.length === limits.items) break;
    const item = byId.get(id)!;
    const candidates = variedPaths(item.paths, fullEvidence);
    let kept: ImpactItem | undefined;
    let additional: WorkspaceImpactSummary["evidence"] = [];
    let cost = 0;
    // A long path may be skipped while a shorter independent path still fits.
    const paths: string[][] = [];
    for (const path of candidates) {
      if (paths.length === 4) break;
      const proposed = [...paths, path];
      const refs = [...new Set(proposed.flat())].filter((id) => !projected.has(id)).map((id) => pointer(fullEvidence.get(id)!));
      const row = { ...item, paths: proposed, omittedPaths: item.omittedPaths + item.paths.length - proposed.length };
      const rowCost = bytes(row) + 1 + refs.reduce((total, evidence) => total + bytes(evidence) + 1, 0);
      if (rowCost <= remaining) {
        kept = row;
        cost = rowCost;
        additional = refs;
        paths.push(path);
      }
    }
    if (!kept) continue;
    remaining -= cost;
    summary.items.push(kept);
    shortened += item.paths.length - kept.paths.length;
    for (const row of additional) {
      projected.add(row.id);
      summary.evidence.push(row);
    }
  }
  const missingItems = items.length - summary.items.length;
  summary.omittedItems += missingItems;
  if (missingItems) coverage.push({ stage: "summary", status: "truncated", code: "item-or-summary-byte-limit", count: missingItems });
  if (shortened) coverage.push({ stage: "summary", status: "truncated", code: "path-output-limit", count: shortened });
  return bytes(summary) <= limits.summaryBytes ? summary : refuse();
}

export function fitDetail(
  detail: WorkspaceImpactDetail, evidence: ReadonlyMap<string, ImpactEvidence>, requested: ReadonlySet<string>,
  paths: WorkspaceImpactDetail["paths"], limits: WorkspaceImpactSummary["limits"],
): WorkspaceImpactDetail {
  let available = limits.detailBytes - bytes(detail) - 260;
  const included = new Set<string>();
  const wanted = new Set([...requested, ...paths.flatMap(({ evidenceIds }) => evidenceIds)]);
  const add = (ids: readonly string[], extra = 0): boolean => {
    const unique = [...new Set(ids)].filter((id) => !included.has(id));
    const rows = unique.map((id) => evidence.get(id)!);
    const cost = extra + rows.reduce((total, row) => total + bytes(row) + 1, 0);
    if (included.size + rows.length > limits.detailItems || cost > available) return false;
    available -= cost;
    for (const row of rows) {
      included.add(row.id);
      detail.evidence.push(row);
    }
    return true;
  };
  for (const id of requested) add([id]);
  for (const path of paths) {
    if (add(path.evidenceIds, bytes(path) + 1)) detail.paths.push(path);
  }
  detail.omittedPaths = paths.length - detail.paths.length;
  detail.omittedEvidence = wanted.size - detail.evidence.length;
  if (detail.omittedEvidence) detail.coverage.push({
    stage: "detail", status: "truncated", code: "detail-item-or-byte-limit", count: detail.omittedEvidence,
  });
  if (detail.omittedPaths) detail.coverage.push({
    stage: "detail", status: "truncated", code: "detail-path-byte-limit", count: detail.omittedPaths,
  });
  return detail;
}
