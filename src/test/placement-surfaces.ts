/**
 * Pages and the surfaces that read their evidence placement, composed as each
 * route composes them, for tests that assert every surface agrees (ADR-0059):
 * the drift dashboard (its rows, its summary strip and the Lag beside them),
 * the reader route, and get_page. The placement acceptance rows use them over
 * hand-written stamps, and the write side over the stamps CodeWiki itself
 * writes, so the two read a Page exactly alike.
 */

import { splitPage } from "@/lib/wiki/page/frontmatter";
import { contentHash } from "@/lib/code/hash";
import type { sweepDrift } from "@/lib/wiki/freshness/sweep";
import { resolveSymbol } from "@/lib/code/symbol-index";
import type { GitPort } from "@/lib/git";
import { driftDashboardPages } from "@/lib/wiki/freshness/drift-payload";
import { summarizeWikiFreshness } from "@/lib/wiki/freshness/freshness-summary";
import { freshnessAnchor } from "@/lib/wiki/placement/placement-summary";
import { measureWikiLag, readTrunkBasis } from "@/lib/wiki/freshness/lag-trunk";
import { pageFreshness, readPageFreshness } from "@/lib/wiki/freshness/page-freshness";
import { remedyInstruction } from "@/lib/wiki/placement/placement-summary";
import { resolveFreshnessThresholds } from "@/lib/wiki/placement/policy";
import type { WikiTarget } from "@/lib/wiki/store/target";

type SymbolRef = {
  kind: "symbol";
  path: string;
  symbol: string;
  located_at?: string;
  /** The source whose `symbol` the Reference's hashes are taken from; none when absent. */
  hashed?: string;
};
type FileRef = { kind: "file"; path: string };
type Cap = { path: string; symbol: string; purpose: string; hashed: string };

type Swept = Extract<Awaited<ReturnType<typeof sweepDrift>>, { ok: true }>;

/** The body and signature hashes of `symbol` in `source`, as capture takes them. */
export async function hashes(
  source: string,
  symbol: string,
): Promise<{ body_hash: string; signature_hash: string }> {
  const resolved = await resolveSymbol(source, "typescript", symbol);
  if (!resolved) throw new Error(`fixture: ${symbol} does not resolve`);
  return { body_hash: contentHash(resolved.text), signature_hash: contentHash(resolved.signature) };
}

/** The YAML lines of one Reference or Capability's hashes, taken from `source`. */
async function hashLines(source: string | undefined, symbol: string, indent: string): Promise<string[]> {
  if (source === undefined) return [];
  const { body_hash, signature_hash } = await hashes(source, symbol);
  return [`${indent}body_hash: "${body_hash}"`, `${indent}signature_hash: "${signature_hash}"`];
}

/** A Page's bytes: `slug` as its title, `anchor` as its Freshness anchor. */
export async function pageSource(
  slug: string,
  anchor: string,
  refs: ReadonlyArray<SymbolRef | FileRef>,
  caps: readonly Cap[] = [],
): Promise<string> {
  const lines = [
    "---",
    `id: ${slug.toUpperCase().replace(/-/g, "")}`,
    `title: ${slug}`,
    "type: module",
    `generated_at_sha: "${anchor}"`,
    "references:",
  ];
  for (const ref of refs) {
    lines.push(`  - kind: ${ref.kind}`, `    path: ${ref.path}`);
    if (ref.kind === "symbol") {
      lines.push(`    symbol: ${ref.symbol}`);
      if (ref.located_at) lines.push(`    located_at: "${ref.located_at}"`);
      lines.push(...(await hashLines(ref.hashed, ref.symbol, "    ")));
    }
  }
  if (caps.length > 0) lines.push("capabilities:");
  for (const cap of caps) {
    lines.push(
      `  - path: ${cap.path}`,
      `    symbol: ${cap.symbol}`,
      `    purpose: ${cap.purpose}`,
      "    status: exported",
      ...(await hashLines(cap.hashed, cap.symbol, "    ")),
    );
  }
  lines.push("---", "", `# ${slug}`, "");
  return lines.join("\n");
}

/** Lag for every swept Page, measured as the drift dashboard does: on the sweep's own placement. */
export async function sweptLag(swept: Swept, git?: GitPort) {
  const measured = await measureWikiLag({
    placement: swept.placement,
    pages: swept.pages.map((page) => ({
      key: page.slug,
      anchor: freshnessAnchor(page),
      files: page.refs.map((ref) => ref.ref.path),
    })),
    ...(git ? { git } : {}),
  });
  const reading = await readTrunkBasis(swept.placement, measured.order, {
    ...(git ? { git } : {}),
    now: () => 0,
  });
  return { ...measured, reading };
}

/** A Page's freshness as get_page reads it, from the source a wiki holds. */
export async function readFreshness(target: WikiTarget, slug: string, source: string, git?: GitPort) {
  const split = splitPage(source);
  if (!split) throw new Error(`fixture page ${slug} does not parse`);
  return pageFreshness(target, { key: slug, frontmatter: split.frontmatter }, git ? { git } : {});
}

/** A Page's verdict as the reader route reads it: the one per-Page composition. */
export async function readVerdict(target: WikiTarget, slug: string, source: string, git?: GitPort) {
  const split = splitPage(source);
  if (!split) throw new Error(`fixture page ${slug} does not parse`);
  return readPageFreshness(target, { key: slug, frontmatter: split.frontmatter }, git ? { git } : {});
}

/** The drift dashboard's rows and summary strip, composed as its route composes them. */
export async function dashboard(
  target: WikiTarget,
  swept: Swept,
  lag: Awaited<ReturnType<typeof sweptLag>>,
) {
  const rows = driftDashboardPages(swept.pages, {
    lag: lag.lag,
    thresholds: await resolveFreshnessThresholds(target.wikiDir),
  });
  return { rows, summary: summarizeWikiFreshness(rows, { tipAt: lag.reading?.tipAt ?? null }) };
}

/** The words a Page held back by pull reads, `held` of `total` citations uncompared. */
export function pullReason(held: number, total: number, trunk = "main"): string {
  return (
    `${held} of ${total} citation${total === 1 ? "" : "s"} ${held === 1 ? "was" : "were"} not ` +
    "compared, because this Page holds evidence newer than this checkout, whose working tree " +
    `predates the code it describes. ${remedyInstruction("pull", trunk)}`
  );
}
