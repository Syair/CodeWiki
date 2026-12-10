import { createFileCache } from "@/lib/code/read-source";
import { COMPARED, checkReference, createSweepResolver } from "@/lib/drift/check";
import type { MapEvidenceCapture } from "@/lib/wiki/feature-map/schema";
import type { ReferenceAnchor } from "@/lib/wiki/page/schema";
import type { ImpactEvidence, ImpactLocation, ImpactTarget } from "./schema";
import { isImpactPath } from "./schema";
import { memberTarget, type ImpactScopeMember } from "./scope";
import { compareText, digest } from "./snapshot";

type EvidenceInput = Omit<ImpactEvidence, "id">;
export type ImpactStep = { evidence: ImpactEvidence; terminal?: boolean };
export type DirectPath = { target: ImpactTarget; evidence: ImpactEvidence[] };

export function targetKey({ kind, memberId, featureId, path, symbol, page }: ImpactTarget): string {
  return JSON.stringify([memberId, kind, featureId ?? path ?? page ?? null, symbol ?? null]);
}

export function fileTarget(member: ImpactScopeMember, path: string, symbol?: string): ImpactTarget {
  return { ...memberTarget(member), kind: symbol ? "symbol" : "file", path, ...(symbol && { symbol }) };
}

export function featureTarget(member: ImpactScopeMember, featureId: NonNullable<ImpactTarget["featureId"]>): ImpactTarget {
  return { ...memberTarget(member), kind: "feature", featureId };
}

export function evidenceOf(workspaceId: string, evidence: EvidenceInput, identity?: unknown): ImpactEvidence {
  const { kind, from, to } = evidence;
  const id = "ie_" + digest([workspaceId, kind, from && targetKey(from), targetKey(to), identity ?? null]);
  return { id, ...evidence };
}

export function locationsOf(evidence: readonly ImpactEvidence[], field: "locations" | "tests", limit: number): ImpactLocation[] {
  const unique = new Map<string, ImpactLocation>();
  for (const piece of evidence) for (const location of piece[field]) unique.set(JSON.stringify(location), location);
  return [...unique.entries()].sort(([a], [b]) => compareText(a, b)).slice(0, limit).map(([, value]) => value);
}

export function testLocations(locations: ImpactLocation[]): ImpactLocation[] {
  return locations.filter(({ path }) => /(^|\/)(?:__tests__|tests|test)\//.test(path) || /(?:[._-](?:test|spec)|^test_[^/]+)\.[^/.]+$/.test(path));
}

export function storedAnchor(reference: ReferenceAnchor): ReferenceAnchor | null {
  const path = reference.path.replace(/\\/g, "/").replace(/^(\.\/)+/, "");
  if (!isImpactPath(path)) return null;
  if (reference.kind === "symbol" && (reference.symbol.length > 256 || /[\p{Cc}]/u.test(reference.symbol))) return null;
  return { ...reference, path };
}

export class EvidenceReader {
  private readonly resolver = createSweepResolver();
  constructor(private readonly signal: AbortSignal) {}

  async location(member: ImpactScopeMember, path: string): Promise<ImpactLocation | null> {
    const reading = await member.source?.read(path);
    this.signal.throwIfAborted();
    return reading?.kind === "ok" ? {
      memberId: member.info.id, basis: "current", commit: member.info.revision.commit, path, contentHash: reading.hash,
    } : null;
  }

  async reference(member: ImpactScopeMember, reference: ReferenceAnchor, capture?: MapEvidenceCapture, hash?: string): Promise<{
    freshness: ImpactEvidence["freshness"]; locations: ImpactLocation[]; capture?: ImpactEvidence["capture"];
    limited?: true;
  }> {
    const source = member.source;
    if (!source) return { freshness: "gap", locations: [] };
    const file = await source.read(reference.path);
    this.signal.throwIfAborted();
    const snapshot = capture?.state === "captured" ? capture.snapshot : null;
    const stamp = snapshot ? { capture: { commit: snapshot.commit.slice(0, 128), clean: snapshot.clean } } : {};
    if (file.kind === "missing") return { freshness: "broken", locations: [], ...stamp };
    if (file.kind !== "ok") return { freshness: "gap", locations: [], ...stamp, ...(file.kind === "limit" && { limited: true }) };
    const files = createFileCache();
    files.set(reference.path, Promise.resolve({ kind: "ok", text: file.text, fingerprint: file.hash }));
    const expectedHash = capture?.state === "captured" ? capture.contentHash : hash;
    // The sweep resolver's path key is safe only within one fixed source snapshot.
    const sourceKey = JSON.stringify([source.root, reference.path, file.hash]);
    const verdict = await checkReference({ ...reference, body_hash: expectedHash }, null, source.root,
      (text, lang, symbol) => this.resolver(text, lang, symbol, sourceKey), COMPARED, files);
    this.signal.throwIfAborted();
    const location: ImpactLocation = {
      memberId: member.info.id, basis: "current", commit: member.info.revision.commit, path: reference.path, contentHash: file.hash,
    };
    if (verdict.status === "fresh") {
      if (reference.kind === "symbol") location.symbol = reference.symbol;
      if (reference.kind === "lines") location.lines = reference.lines;
    }
    const freshness = capture?.state === "uncaptured" && verdict.status !== "broken" ? "uncaptured" : verdict.status;
    return { freshness, locations: [location], ...stamp };
  }
}
