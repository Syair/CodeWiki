import { setImmediate as nextTurn } from "node:timers/promises";
import { sourceFingerprint } from "@/lib/code/hash";
import { OperationError } from "@/lib/outcome";
import { langForPath } from "@/lib/code/treesitter";
import { splitPage } from "@/lib/wiki/page/frontmatter";
import type { CompareSymbolReference } from "@/lib/wiki/freshness/impact-io";
import { referenceAnchor, referenceUnitKey, type ReferenceAnchor } from "@/lib/wiki/page/schema";
import { isValidSlug } from "@/lib/wiki/store/read";
import { parseImpactDiff } from "./diff";
import { evidenceOf, featureTarget, fileTarget, storedAnchor, testLocations, type DirectPath, type EvidenceReader } from "./evidence";
import { isImpactPath, type ImpactChange, type ImpactCoverage, type ImpactInput, type ImpactLimits, type ImpactLocation, type ImpactReplay } from "./schema";
import { memberTarget, wikiPathInCheckout, type ImpactScope } from "./scope";
import { compareText, safePath, type ScanBudget } from "./snapshot";

const MAX_REFERENCE_WORK = 2048;

export async function freezeInput(
  request: ImpactInput, scope: ImpactScope, limits: ImpactLimits,
): Promise<ImpactReplay> {
  if (request.kind === "seeds") {
    const seeds = new Map(request.seeds.map((seed) => [JSON.stringify(seed), seed]));
    return { kind: "seeds", seeds: [...seeds].sort(([a], [b]) => compareText(a, b)).map(([, seed]) => seed) };
  }
  const diff = request.kind === "diff" ? parseImpactDiff(request.diff) : null;
  if (!scope.selected.git || !scope.selected.info.revision.commit) {
    throw new OperationError("conflict", "This Workspace member has no readable Git checkout revision.");
  }
  const git = scope.selected.git;
  const base = await git.requireCommit(request.base);
  if (request.kind === "commits") return { kind: "commits", base, head: await git.requireCommit(request.head) };
  const wiki = wikiPathInCheckout(scope.selected);
  const changes = diff!.filter(({ path, oldPath }) =>
    !wiki || ![path, oldPath].some((value) => value === wiki || value?.startsWith(wiki + "/")));
  return { kind: "diff", base, source: request.source, diffHash: sourceFingerprint(request.diff),
    changes: changes.slice(0, limits.changes), omittedChanges: Math.max(0, changes.length - limits.changes) };
}

type Origin = { direct: DirectPath; path: string; symbol?: string; referenceChange?: CompareSymbolReference; oldPath?: true };

export async function directImpact(
  scope: ImpactScope, input: ImpactReplay, limits: ImpactLimits, budget: ScanBudget, reader: EvidenceReader,
  coverage: ImpactCoverage[], signal: AbortSignal,
): Promise<DirectPath[]> {
  const { selected, workspace } = scope;
  const { source, git } = selected;
  const memberId = selected.info.id;
  const record = (status: ImpactCoverage["status"], code: string, fields: Pick<ImpactCoverage, "path" | "count"> = {}) =>
    coverage.push({ stage: "changes", status, code, memberId, ...fields });
  const direct: DirectPath[] = [];
  const origins: Origin[] = [];
  const wiki = wikiPathInCheckout(selected);
  const excluded = (path: string) => wiki !== null && (path === wiki || path.startsWith(wiki + "/"));

  if (input.kind === "seeds") {
    for (const [index, seed] of input.seeds.entries()) {
      if (index >= limits.changes) {
        record("truncated", "change-limit", { count: input.seeds.length - index });
        break;
      }
      if (seed.kind === "feature") {
        const feature = selected.map?.features.find(({ featureId }) => seed.featureId === featureId);
        if (!feature) {
          record(selected.map ? "searched-without-matches" : "unavailable", "feature-seed-unresolved");
          continue;
        }
        const to = featureTarget(selected, seed.featureId);
        const evidence = evidenceOf(workspace.id, {
          kind: "feature-seed", to, freshness: "none", review: "none", locations: [], tests: [],
        });
        direct.push({ target: to, evidence: [evidence] });
        const citations = [...feature.evidence].sort((a, b) => compareText(referenceUnitKey(a.reference), referenceUnitKey(b.reference)));
        for (const { reference, capture } of citations.slice(0, 8)) {
          const anchor = storedAnchor(reference);
          if (!anchor) {
            record("unsupported", "unsafe-or-unsupported-reference-path");
            continue;
          }
          const { freshness, locations, capture: stamp, limited } = await reader.reference(selected, anchor, capture);
          if (limited) record("truncated", "reference-file-read-limit", { path: anchor.path });
          const referenceEvidence = evidenceOf(workspace.id, {
            kind: "feature-reference", to, freshness, review: "none", locations, tests: testLocations(locations),
            referenceMatch: anchor.kind === "lines" ? "line-range" : anchor.kind, ...(stamp && { capture: stamp }),
          }, referenceUnitKey(anchor));
          direct.push({ target: to, evidence: [evidence, referenceEvidence] });
        }
        if (citations.length > 8) record("truncated", "feature-seed-reference-limit", { count: citations.length - 8 });
        continue;
      }
      const { path } = seed;
      if (excluded(path)) throw new OperationError("bad-request", "A source seed names the member's wiki.");
      if (source && (await safePath(source.root, path, signal)).kind === "unsafe") {
        throw new OperationError("bad-request", "A source seed uses a link or a noncanonical path.");
      }
      const symbol = seed.kind === "symbol" ? seed.symbol : undefined;
      const to = fileTarget(selected, path, symbol);
      const reading = await reader.reference(selected, symbol ? { kind: "symbol", path, symbol } : { kind: "file", path });
      const { freshness, locations } = reading;
      if (reading.limited) record("truncated", "seed-file-read-limit", { path });
      if (!locations.length) record("unavailable", "seed-file-unavailable", { path });
      if (symbol && !langForPath(path)) record("unsupported", "no-symbol-grammar", { path });
      if (symbol && freshness === "broken") record("searched-without-matches", "symbol-seed-unresolved", { path });
      const evidence = evidenceOf(workspace.id, {
        kind: seed.kind === "symbol" ? "symbol-seed" : "file-seed", to, freshness, review: "none",
        locations, tests: testLocations(locations),
      });
      const row = { target: to, evidence: [evidence] };
      direct.push(row);
      origins.push({ direct: row, path, symbol });
    }
  } else if (git) {
    const result = input.kind === "commits" ? await git.changes(input.base, input.head)
      : { kind: "ok" as const, changes: input.changes };
    if (result.kind !== "ok") {
      record(result.kind === "limit" ? "truncated" : "unavailable", "commit-diff-unavailable");
      return direct;
    }
    const currentBasis = selected.info.revision.commit;
    if ((input.kind === "commits" && input.head !== currentBasis) ||
        (input.kind === "diff" && (input.base !== currentBasis || input.source === "external"))) {
      record("unavailable", "requested-source-differs-from-current-checkout");
    }
    if (input.kind === "diff") record("unsupported", "supplied-diff-result-is-declared-not-reconstructed");
    let unsupported = 0;
    const changes = result.changes.filter(({ path, oldPath }) => {
      if (!isImpactPath(path) || (oldPath && !isImpactPath(oldPath))) {
        unsupported++;
        return false;
      }
      return !excluded(path) && (oldPath === undefined || !excluded(oldPath));
    });
    if (unsupported) record("unsupported", "nonportable-git-path", { count: unsupported });
    const omitted = Math.max(0, changes.length - limits.changes) + (input.kind === "diff" ? input.omittedChanges : 0);
    if (omitted) record("truncated", "change-limit", { count: omitted });
    if (changes.length) record("searched", "changed-source-paths");
    else if (!omitted && !unsupported) record("searched-without-matches", "no-changed-source-paths");
    for (const change of changes.slice(0, limits.changes)) {
      await nextTurn(undefined, { signal });
      if (source) {
        for (const value of change.oldPath ? [change.path, change.oldPath] : [change.path]) {
          if ((await safePath(source.root, value, signal)).kind === "unsafe") {
            if (input.kind === "diff") throw new OperationError("bad-request", "A supplied diff path uses a link or a noncanonical path.");
            record("unavailable", "current-changed-path-unsafe", { path: value });
          }
        }
      }
      await appendChange(change, input.kind === "commits" ? input.head : null);
    }
    async function appendChange(change: ImpactChange, head: string | null) {
      const { path, oldPath } = change;
      const old = oldPath ?? path;
      const base = input.kind === "seeds" ? null : input.base;
      if (!base) return;
      const symbols = await git!.symbols(change, base, head, budget);
      if (symbols.status !== "ok") record(
        symbols.status === "limit" ? "truncated" : symbols.status,
        !langForPath(path) || !langForPath(old) ? "no-symbol-grammar" : "change-symbols-unavailable", { path },
      );
      if (/(?:^|\/)(?:[^/]+\.(?:json|ya?ml|toml|ini)|(?:Dockerfile|Makefile))$/i.test(path)) {
        record("unsupported", "configuration-semantics-unmodeled", { path });
      }
      if (change.status === "deleted" || change.status === "renamed") {
        coverage.push({ stage: "http", memberId, path: old, status: "not-scanned", code: "previous-http-surface-not-scanned" });
      }
      const to = fileTarget(selected, path);
      const location = change.status === "deleted" ? null : await reader.location(selected, path);
      // Probe the old locator too so a missing tracked file is visible on the current basis.
      if (change.status === "deleted" || (oldPath && change.status === "renamed")) await source?.read(old);
      const locations: ImpactLocation[] = location ? [location] : [];
      if (symbols.beforeRead) locations.push({ memberId, path: old, basis: "base", commit: base });
      if (symbols.afterRead && head) locations.push({ memberId, path, basis: "head", commit: head });
      const evidence = evidenceOf(workspace.id, {
        kind: "file-change", to, freshness: "observed", review: "none", change,
        ...(symbols.symbols && { symbols: symbols.symbols }), locations, tests: testLocations(locations),
      }, change);
      const row = { target: to, evidence: [evidence] };
      direct.push(row);
      origins.push({ direct: row, path, referenceChange: symbols.referenceChange });
      if (oldPath && change.status === "renamed") {
        const oldTarget = fileTarget(selected, oldPath);
        const oldRow = { target: oldTarget, evidence: [evidence] };
        direct.push(oldRow);
        origins.push({ direct: oldRow, path: oldPath, referenceChange: symbols.referenceChange, oldPath: true });
      }
    }
  }

  if (!origins.length || !selected.wiki) return direct;
  const byPath = new Map<string, Origin[]>();
  for (const origin of origins) {
    const list = byPath.get(origin.path) ?? [];
    list.push(origin);
    byPath.set(origin.path, list);
  }
  let referenceWork = 0;
  let matches = 0;
  let incomplete = false;
  const refGap = (status: ImpactCoverage["status"], code: string, path?: string) => {
    incomplete = true;
    coverage.push({ stage: "references", status, code, memberId, ...(path && { path }) });
  };

  async function matchReference(to: DirectPath["target"], raw: ReferenceAnchor, capture?: Parameters<EvidenceReader["reference"]>[2], hash?: string) {
    if (++referenceWork > MAX_REFERENCE_WORK) return;
    const anchor = storedAnchor(raw);
    if (!anchor) {
      refGap("unsupported", "unsafe-or-unsupported-reference-path");
      return;
    }
    for (const origin of byPath.get(anchor.path) ?? []) {
      if (referenceWork++ >= MAX_REFERENCE_WORK) return;
      let referenceMatch: "file" | "symbol" = "file";
      if (anchor.kind === "symbol") {
        if (origin.symbol && origin.symbol !== anchor.symbol) continue;
        const match = origin.referenceChange?.(anchor.symbol, origin.oldPath);
        if (match === "unchanged") continue;
        if (match === "ambiguous") {
          refGap("unavailable", "ambiguous-declaration-comparison", anchor.path);
          continue;
        }
        if (match === "changed" || origin.symbol) referenceMatch = "symbol";
      }
      if (origin.referenceChange && anchor.kind === "lines") {
        refGap("unsupported", "line-range-change-attribution-unavailable", anchor.path);
        continue;
      }
      const { freshness, locations, capture: stamp, limited } = await reader.reference(selected, anchor, capture, hash);
      if (limited) refGap("truncated", "reference-file-read-limit", anchor.path);
      const evidence = evidenceOf(workspace.id, {
        kind: to.kind === "feature" ? "feature-reference" : "page-reference", to, from: origin.direct.target,
        freshness, review: "none", referenceMatch, ...(stamp && { capture: stamp }),
        locations, tests: testLocations(locations),
      }, referenceUnitKey(anchor));
      direct.push({ target: to, evidence: [...origin.direct.evidence, evidence] });
      matches++;
    }
  }

  features: for (const feature of [...selected.map?.features ?? []].sort((a, b) => compareText(a.featureId, b.featureId))) {
    for (const { reference, capture } of [...feature.evidence].sort((a, b) => compareText(referenceUnitKey(a.reference), referenceUnitKey(b.reference)))) {
      await matchReference(featureTarget(selected, feature.featureId), reference, capture);
      if (referenceWork >= MAX_REFERENCE_WORK) break features;
    }
  }
  if (referenceWork < MAX_REFERENCE_WORK) {
    const pages = await selected.wiki.list();
    if (pages.kind !== "ok") refGap(pages.kind === "limit" ? "truncated" : "unavailable", "page-list-unavailable");
    else pages: for (const entry of pages.entries) {
      if (!entry.name.endsWith(".mdx")) continue;
      const slug = entry.name.slice(0, -4);
      if (!isValidSlug(slug) || !isImpactPath(entry.name) || slug.length > 256) continue;
      const file = await selected.wiki.read(entry.name);
      if (file.kind !== "ok") {
        refGap(file.kind === "limit" ? "truncated" : "unavailable", "page-file-unavailable");
        continue;
      }
      const page = splitPage(file.text)?.frontmatter;
      if (!page) {
        refGap("unavailable", "page-references-unreadable");
        continue;
      }
      for (const ref of page.references ?? []) {
        await matchReference({ ...memberTarget(selected), kind: "page", page: slug, pageId: page.id?.slice(0, 128) ?? null },
          referenceAnchor(ref), undefined, ref.body_hash);
        if (referenceWork >= MAX_REFERENCE_WORK) break pages;
      }
    }
  }
  if (referenceWork >= MAX_REFERENCE_WORK) refGap("truncated", "reference-comparison-limit");
  if (!incomplete) coverage.push({
    stage: "references", status: matches ? "searched" : selected.map ? "searched-without-matches" : "searched",
    code: selected.map ? "current-feature-and-page-references" : "current-page-references", memberId,
  });
  return direct;
}
