import { contentHash } from "@/lib/code/hash";
import type { ResolvedSymbol } from "@/lib/code/symbol";
import { selectDeclaration } from "@/lib/code/symbol-index";
import { toPosixPath } from "@/lib/util/path";
import type { FeatureId } from "@/lib/wiki/feature-map/id";
import type { FeatureMap, MapEvidence } from "@/lib/wiki/feature-map/schema";
import { referenceUnitKey, type ReferenceAnchor } from "@/lib/wiki/page/schema";

type AttributedFeature = { featureId: FeatureId; references: ReferenceAnchor[] };

/** All Features at the strongest available precision. A tie is retained for review. */
export type FeatureAttribution = {
  kind: "symbol" | "line-range" | "file-only" | "unresolved";
  features: AttributedFeature[];
  /** Captured line ranges covering the observation whose current text differs from the capture. */
  staleLineReferences?: { featureId: FeatureId; reference: ReferenceAnchor }[];
};

export type RelationshipSource = {
  anchor: ReferenceAnchor;
  freshness: "observed" | "unknown";
  /** Fingerprint of the anchor's content in this collection, without a claim about Git. */
  snapshot: { contentHash: string } | null;
  attribution: FeatureAttribution;
};

type Citation = MapEvidence & { featureId: FeatureId };
type SourcePosition = { line: number; endLine?: number; offset?: number; handlerOffset?: number };
const precision = ["symbol", "lines", "file"] as const;
const enclosesLine = (start: number, end: number, line: number) => start <= line && line <= end;
const enclosesOffset = (symbol: ResolvedSymbol, offset: number | undefined) =>
  offset !== undefined && symbol.span !== undefined && symbol.span.start <= offset && offset < symbol.span.end;

const normalizePath = (path: string) => toPosixPath(path).replace(/^(\.\/)+/, "");

export function indexFeatureCitations(map: FeatureMap | null): Map<string, Citation[]> {
  const byPath = new Map<string, Citation[]>();
  for (const feature of map?.features ?? []) {
    for (const { reference, capture } of feature.evidence) {
      const path = normalizePath(reference.path);
      const entry = { featureId: feature.featureId, reference: { ...reference, path }, capture };
      const citations = byPath.get(path);
      if (citations) citations.push(entry);
      else byPath.set(path, [entry]);
    }
  }
  return byPath;
}

function attribution(
  citations: readonly Citation[],
  symbols: ReadonlyMap<string, ResolvedSymbol[]>,
  line: number,
  offset: number | undefined,
): FeatureAttribution {
  for (const kind of precision) {
    const features = new Map<FeatureId, ReferenceAnchor[]>();
    for (const { featureId, reference } of citations) {
      if (reference.kind !== kind) continue;
      if (reference.kind === "symbol") {
        const match = selectDeclaration(symbols, reference.symbol);
        if (!match || match.ambiguous || !enclosesOffset(match, offset)) continue;
        const qualifier = reference.symbol.split(".").at(-2);
        if (qualifier && qualifier !== match.container) continue;
      }
      if (reference.kind === "lines" && !enclosesLine(...reference.lines, line)) continue;
      const references = features.get(featureId);
      if (references) references.push(reference);
      else features.set(featureId, [reference]);
    }
    if (features.size > 0) {
      return {
        kind: kind === "file" ? "file-only" : kind === "lines" ? "line-range" : "symbol",
        features: [...features.keys()].sort().map((featureId) => {
          const references = new Map(features.get(featureId)!.map((reference) => [referenceUnitKey(reference), reference]));
          return { featureId, references: [...references.keys()].sort().map((key) => references.get(key)!) };
        }),
      };
    }
  }
  return { kind: "unresolved", features: [] };
}

function enclosingSymbols(symbols: ReadonlyMap<string, ResolvedSymbol[]>): { symbol: string; declaration: ResolvedSymbol }[] {
  return [...symbols].flatMap(([name, declarations]) =>
    declarations.flatMap((declaration) => {
      const symbol = declaration.container ? `${declaration.container}.${name}` : name;
      // selectDeclaration can return a flagged copy. Only the actual, unique declaration is a stable locator.
      return selectDeclaration(symbols, symbol) === declaration ? [{ symbol, declaration }] : [];
    }),
  ).sort((a, b) =>
    spanLength(a.declaration) - spanLength(b.declaration) ||
    (b.declaration.span?.start ?? 0) - (a.declaration.span?.start ?? 0) ||
    (a.symbol < b.symbol ? -1 : a.symbol > b.symbol ? 1 : 0));
}

const spanLength = ({ span }: ResolvedSymbol) => span ? span.end - span.start : Number.MAX_SAFE_INTEGER;
const compareText = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;

/**
 * Build anchors and do attribution against the bytes the HTTP reader saw.
 * A line-range anchor can move or name different code after a line edit.
 */
export function locateRelationshipSource(
  file: string,
  text: string,
  positions: readonly SourcePosition[],
  citations: readonly Citation[],
  symbols: ReadonlyMap<string, ResolvedSymbol[]> = new Map(),
): Map<number, RelationshipSource> {
  const declarations = enclosingSymbols(symbols);
  const sourceLines = text.split("\n");
  if (!text || text.endsWith("\n")) sourceLines.pop();
  const current: Citation[] = [];
  const stale: Citation[] = [];
  for (const citation of citations) {
    const { reference, capture } = citation;
    if (reference.kind === "lines") {
      const [start, end] = reference.lines;
      if (start < 1 || end < start || end > sourceLines.length) continue;
      if (capture.state === "captured" && capture.contentHash !== contentHash(sourceLines.slice(start - 1, end).join("\n"))) {
        stale.push(citation);
        continue;
      }
    }
    current.push(citation);
  }
  const found = new Map<number, RelationshipSource>();
  for (const { line, endLine, offset, handlerOffset } of positions) {
    const lookup = handlerOffset ?? offset;
    const match = declarations.find(({ declaration }) => enclosesOffset(declaration, lookup));
    const lastLine = endLine ?? line;
    const anchor: ReferenceAnchor = match ? { kind: "symbol", path: file, symbol: match.symbol } : lineAnchor(file, line, lastLine);
    const source = match?.declaration.text ??
      (line > 0 && lastLine <= sourceLines.length ? sourceLines.slice(line - 1, lastLine).join("\n") : undefined);
    const staleLineReferences = stale.flatMap(({ featureId, reference }) =>
      reference.kind === "lines" && enclosesLine(...reference.lines, line) ? [{ featureId, reference }] : [],
    ).sort((a, b) => compareText(a.featureId, b.featureId) ||
      compareText(referenceUnitKey(a.reference), referenceUnitKey(b.reference)));
    found.set(offset ?? line, {
      anchor,
      freshness: source === undefined ? "unknown" : "observed",
      snapshot: source === undefined ? null : { contentHash: contentHash(source) },
      attribution: { ...attribution(current, symbols, line, lookup), ...(staleLineReferences.length && { staleLineReferences }) },
    });
  }
  return found;
}

export function missingRelationshipSource(file: string, line: number): RelationshipSource {
  return {
    anchor: lineAnchor(file, line),
    freshness: "unknown",
    snapshot: null,
    attribution: { kind: "unresolved", features: [] },
  };
}

const lineAnchor = (path: string, line: number, endLine = line): ReferenceAnchor =>
  ({ kind: "lines", path, lines: [line, endLine] });
