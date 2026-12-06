import { contentHash } from "@/lib/code/hash";
import type { ResolvedSymbol } from "@/lib/code/symbol";
import { indexSymbols, selectDeclaration } from "@/lib/code/symbol-index";
import { langForPath } from "@/lib/code/treesitter";
import { toPosixPath } from "@/lib/util/path";
import type { FeatureId } from "@/lib/wiki/feature-map/id";
import type { FeatureMap } from "@/lib/wiki/feature-map/schema";
import { referenceUnitKey, type ReferenceAnchor } from "@/lib/wiki/page/schema";

type AttributedFeature = { featureId: FeatureId; references: ReferenceAnchor[] };

/** All Features at the strongest available precision. A tie is retained for review. */
export type FeatureAttribution = {
  kind: "symbol" | "line-range" | "file-only" | "unresolved";
  features: AttributedFeature[];
};

export type RelationshipSource = {
  anchor: ReferenceAnchor;
  freshness: "observed" | "unknown";
  /** Fingerprint of the anchor's content in this collection, without a claim about Git. */
  snapshot: { contentHash: string } | null;
  attribution: FeatureAttribution;
};

type Citation = { featureId: FeatureId; reference: ReferenceAnchor };
const precision = ["symbol", "lines", "file"] as const;
const encloses = (start: number, end: number, line: number) => start <= line && line <= end;

const normalizePath = (path: string) => toPosixPath(path).replace(/^(\.\/)+/, "");

export function indexFeatureCitations(map: FeatureMap | null): Map<string, Citation[]> {
  const byPath = new Map<string, Citation[]>();
  for (const feature of map?.features ?? []) {
    for (const { reference } of feature.evidence) {
      const path = normalizePath(reference.path);
      const entry = { featureId: feature.featureId, reference: { ...reference, path } };
      const citations = byPath.get(path);
      if (citations) citations.push(entry);
      else byPath.set(path, [entry]);
    }
  }
  return byPath;
}

function attribution(citations: readonly Citation[], symbols: ReadonlyMap<string, ResolvedSymbol[]>, line: number): FeatureAttribution {
  for (const kind of precision) {
    const features = new Map<FeatureId, ReferenceAnchor[]>();
    for (const { featureId, reference } of citations) {
      if (reference.kind !== kind) continue;
      if (reference.kind === "symbol") {
        const match = selectDeclaration(symbols, reference.symbol);
        if (!match || match.ambiguous || !encloses(match.startLine, match.endLine, line)) continue;
        const qualifier = reference.symbol.split(".").at(-2);
        if (qualifier && qualifier !== match.container) continue;
      }
      if (reference.kind === "lines" && !encloses(...reference.lines, line)) continue;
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
    (a.declaration.endLine - a.declaration.startLine) - (b.declaration.endLine - b.declaration.startLine) ||
    b.declaration.startLine - a.declaration.startLine ||
    (a.symbol < b.symbol ? -1 : a.symbol > b.symbol ? 1 : 0));
}

/**
 * Build anchors and do attribution against the bytes the HTTP reader saw.
 * A line-range anchor can move or name different code after a line edit.
 */
export async function locateRelationshipSource(
  file: string,
  text: string,
  lines: Iterable<number>,
  citations: readonly Citation[],
): Promise<Map<number, RelationshipSource>> {
  const lang = langForPath(file);
  // A grammar that cannot load still leaves a bounded line-range observation.
  const symbols = lang ? await indexSymbols(text, lang).catch(() => new Map<string, ResolvedSymbol[]>()) : new Map<string, ResolvedSymbol[]>();
  const declarations = enclosingSymbols(symbols);
  const sourceLines = text.split("\n");
  if (!text || text.endsWith("\n")) sourceLines.pop();
  const validCitations = citations.filter(({ reference }) =>
    reference.kind !== "lines" || (reference.lines[0] >= 1 && reference.lines[1] <= sourceLines.length));
  return new Map([...new Set(lines)].map((line) => {
    const match = declarations.find(({ declaration }) => encloses(declaration.startLine, declaration.endLine, line));
    const anchor: ReferenceAnchor = match ? { kind: "symbol", path: file, symbol: match.symbol } : lineAnchor(file, line);
    const source = match?.declaration.text ?? sourceLines[line - 1];
    return [line, {
      anchor,
      freshness: source === undefined ? "unknown" : "observed",
      snapshot: source === undefined ? null : { contentHash: contentHash(source) },
      attribution: attribution(validCitations, symbols, line),
    }];
  }));
}

export function missingRelationshipSource(file: string, line: number): RelationshipSource {
  return {
    anchor: lineAnchor(file, line),
    freshness: "unknown",
    snapshot: null,
    attribution: { kind: "unresolved", features: [] },
  };
}

const lineAnchor = (path: string, line: number): ReferenceAnchor => ({ kind: "lines", path, lines: [line, line] });
