/**
 * List the code a change did not touch but a reviewer should read beside it
 * (ADR-0070): three deterministic sources over one open snapshot, merged by
 * Citation unit with every source and reason kept, in a fixed, explained
 * order. Reads only the snapshot's worktrees, never the person's checkout.
 */

import { execFile as execFileCb } from "node:child_process";
import { createHash } from "node:crypto";
import { access, readFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

import { createRepositoryToolExecutor } from "@/lib/agents/repository-tools";
import { changedFiles, gatherImporters } from "@/lib/wiki/freshness/impact-io";
import type { ChangedFile as ImpactChangedFile } from "@/lib/wiki/freshness/impact";
import { indexSymbols } from "@/lib/code/symbol-index";
import { langForPath } from "@/lib/code/treesitter";
import { deriveReferences } from "@/lib/wiki/page/citation-references";
import { roleOf, type Reference } from "@/lib/wiki/page/schema";
import { loadWikiPages } from "@/lib/wiki/store/wiki-pages";
import type { OpenReviewSnapshot } from "./snapshot";
import type {
  CandidateEvidence,
  CandidateSource,
  CandidateUnit,
  ChangedFile,
  ReviewCandidate,
  ReviewDiscovery,
  SourceReport,
} from "./types";

const execFile = promisify(execFileCb);

export type DiscoverOptions = {
  /** Turn a source off, as a controlled comparison does; every source runs by default. */
  sources?: Partial<Record<CandidateSource, boolean>>;
  signal?: AbortSignal;
};

type Range = [number, number];
/** Evidence before its fan-out is known (distributed over the union). */
type EvidenceDraft = CandidateEvidence extends infer E ? (E extends CandidateEvidence ? Omit<E, "fanOut"> : never) : never;

const TEST_PATH = /(^|\/)(__tests__|e2e|tests?)\/|\.(test|spec)\.[cm]?[jt]sx?$/;

export function unitKey(path: string, symbol: string | null, lines: Range | null): string {
  return symbol ? `${path}#${symbol}` : lines ? `${path}#L${lines[0]}-${lines[1]}` : path;
}

function bareOf(symbol: string): string {
  return symbol.includes(".") ? symbol.slice(symbol.lastIndexOf(".") + 1) : symbol;
}

function referenceUnit(ref: Reference): CandidateUnit {
  const symbol = ref.kind === "symbol" ? ref.symbol : null;
  const lines = ref.kind === "lines" ? ref.lines : null;
  return { path: ref.path, symbol, lines, key: unitKey(ref.path, symbol, lines) };
}

/** Line ranges the change rewrote, old side per old path and new side per new path. */
async function hunks(root: string, before: string, head: string): Promise<{ prev: Map<string, Range[]>; next: Map<string, Range[]> }> {
  const { stdout } = await execFile("git", ["diff", "-U0", "-M", "--relative", "--no-color", before, head], {
    cwd: root,
    maxBuffer: 256 * 1024 * 1024,
    windowsHide: true,
  });
  const prev = new Map<string, Range[]>();
  const next = new Map<string, Range[]>();
  const push = (map: Map<string, Range[]>, path: string, start: number, len: number) => {
    if (path === "/dev/null" || len === 0) return;
    map.set(path, [...(map.get(path) ?? []), [start, start + len - 1]]);
  };
  let a = "";
  let b = "";
  for (const line of stdout.split("\n")) {
    if (line.startsWith("--- ")) a = line.slice(4).replace(/^a\//, "");
    else if (line.startsWith("+++ ")) b = line.slice(4).replace(/^b\//, "");
    else {
      const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
      if (!m) continue;
      push(prev, a, Number(m[1]), m[2] === undefined ? 1 : Number(m[2]));
      push(next, b, Number(m[3]), m[4] === undefined ? 1 : Number(m[4]));
    }
  }
  return { prev, next };
}

const overlaps = (ranges: Range[] | undefined, [s, e]: Range) => (ranges ?? []).some(([a, b]) => a <= e && s <= b);
const within = (ranges: Range[] | undefined, line: number) => (ranges ?? []).some(([a, b]) => line >= a && line <= b);

type SymbolIndex = Awaited<ReturnType<typeof indexSymbols>>;

/** The innermost declaration around `line`, named as a Citation names it; null outside any. */
function enclosing(index: SymbolIndex, line: number): string | null {
  let best: { name: string; span: number } | null = null;
  for (const [name, entries] of index) {
    for (const e of entries) {
      if (line < e.startLine || line > e.endLine) continue;
      const span = e.endLine - e.startLine;
      if (!best || span < best.span) best = { name: e.container && !e.inBody ? `${e.container}.${name}` : name, span };
    }
  }
  return best?.name ?? null;
}

/**
 * Discover the candidates of an open snapshot. Each source that cannot see
 * says so in its report and the others still run; every changed file stays
 * in `changes`, with the analyses it did not get.
 */
export async function discoverCandidates(open: OpenReviewSnapshot, opts: DiscoverOptions = {}): Promise<ReviewDiscovery> {
  const { snapshot, headRoot } = open;
  const enabled = (s: CandidateSource) => opts.sources?.[s] !== false;
  const checkpoint = () => opts.signal?.throwIfAborted();

  const wikiRel = snapshot.wiki.kind === "in-repo" ? snapshot.wiki.wikiRel : null;
  // A path relative to the source root that the diff should leave out: the
  // in-repo wiki dir, whose Page edits are the wiki's business.
  const wikiUnderSource =
    wikiRel !== null && (snapshot.sourceRel === "" || wikiRel.startsWith(`${snapshot.sourceRel}/`))
      ? wikiRel.slice(snapshot.sourceRel ? snapshot.sourceRel.length + 1 : 0)
      : ".codewiki";
  const raw = await changedFiles(headRoot, snapshot.before, snapshot.head, { wiki: wikiUnderSource });
  const { prev, next } = await hunks(headRoot, snapshot.before, snapshot.head);
  checkpoint();

  const byPath = new Map<string, ImpactChangedFile>();
  for (const c of raw) {
    byPath.set(c.path, c);
    if (c.oldPath) byPath.set(c.oldPath, c);
  }
  /** Whether the change touched this unit (a whole changed file counts as touched by its whole-file unit). */
  const touched = (path: string, symbol: string | null, lines: Range | null): boolean => {
    const change = byPath.get(path);
    if (!change) return false;
    // Line ranges are judged by the hunks whatever the language; a symbol in
    // a file whose declarations were not read counts as touched.
    if (lines) return overlaps(prev.get(change.oldPath ?? path), lines) || overlaps(next.get(change.path), lines);
    if (!change.symbols) return true;
    if (symbol) {
      const names = new Set([...change.symbols.changed, ...change.symbols.added, ...change.symbols.removed]);
      const dot = symbol.indexOf(".");
      return names.has(symbol) || names.has(bareOf(symbol)) || (dot > 0 && names.has(symbol.slice(0, dot)));
    }
    return true;
  };
  const changedNames = (c: ImpactChangedFile) => (c.symbols ? [...c.symbols.changed, ...c.symbols.removed] : []);
  const triggerKeys = (c: ImpactChangedFile, names?: readonly string[]) =>
    c.symbols ? (names ?? [...c.symbols.changed, ...c.symbols.added, ...c.symbols.removed]).map((n) => `${c.path}#${n}`) : [c.path];

  type Draft = { unit: CandidateUnit; evidence: EvidenceDraft[]; groups: string[] };
  const drafts = new Map<string, Draft>();
  const groupSize = new Map<string, Set<string>>();
  const add = (unit: CandidateUnit, evidence: EvidenceDraft, group: string) => {
    const draft = drafts.get(unit.key) ?? { unit, evidence: [], groups: [] };
    draft.evidence.push(evidence);
    draft.groups.push(group);
    drafts.set(unit.key, draft);
    groupSize.set(group, (groupSize.get(group) ?? new Set()).add(unit.key));
  };
  const reports: SourceReport[] = [];

  // Shared Page: content Pages citing a touched unit list their other References.
  if (!enabled("shared-page")) reports.push({ source: "shared-page", status: "disabled", notes: [] });
  else if (!open.wikiDir) {
    reports.push({ source: "shared-page", status: "unavailable", notes: [snapshot.wiki.kind === "unavailable" ? snapshot.wiki.reason : "No wiki."] });
  } else {
    const notes: string[] = [];
    let mismatched = 0;
    let absent = 0;
    const pages = await loadWikiPages(open.wikiDir).catch(() => null);
    if (pages === null) notes.push("The wiki snapshot could not be read.");
    for (const page of pages ?? []) {
      const fm = page.frontmatter;
      if (!fm || roleOf(fm) !== "content") continue;
      const body = deriveReferences(page.body ?? "").references;
      const stored = fm.references ?? [];
      const refs = body.length ? body : stored;
      if (body.length && stored.length) {
        const a = new Set(body.map((r) => referenceUnit(r).key));
        const b = new Set(stored.map((r) => referenceUnit(r).key));
        if (a.size !== b.size || [...a].some((k) => !b.has(k))) mismatched += 1;
      }
      const units = refs.map(referenceUnit);
      const triggers = units.filter((u) => touched(u.path, u.symbol, u.lines)).map((u) => u.key);
      if (!triggers.length) continue;
      for (const unit of units) {
        if (touched(unit.path, unit.symbol, unit.lines)) continue;
        if (!(await access(join(headRoot, unit.path)).then(() => true, () => false))) {
          absent += 1;
          continue;
        }
        add(
          unit,
          { source: "shared-page", page: { id: page.id, slug: page.slug, title: fm.title }, citations: body.length ? "body" : "frontmatter", triggers },
          `page:${page.slug}`,
        );
      }
    }
    if (mismatched) notes.push(`${mismatched} Pages' body Citations differ from their stored References; body Citations were read.`);
    if (absent) notes.push(`${absent} cited units name a file absent at head and were left out.`);
    reports.push({ source: "shared-page", status: pages === null ? "unavailable" : "ran", notes });
  }
  checkpoint();

  // Import mention: ADR-0068's one hop, at the declarations a mention reaches.
  if (!enabled("import")) reports.push({ source: "import", status: "disabled", notes: [] });
  else {
    const { importers, outsideGraph } = await gatherImporters(headRoot, raw);
    const notes: string[] = [];
    if (outsideGraph.length) notes.push(`${outsideGraph.length} changed files are outside the import graph.`);
    if (importers === null) reports.push({ source: "import", status: "unavailable", notes: ["The import graph could not be built.", ...notes] });
    else {
      for (const change of raw) {
        for (const importer of importers.get(change.path) ?? []) {
          if (!importer.mentions.length) continue;
          const declarations = importer.affected?.length ? importer.affected : [null];
          for (const symbol of declarations) {
            if (touched(importer.path, symbol, null)) continue;
            add(
              { path: importer.path, symbol, lines: null, key: unitKey(importer.path, symbol, null) },
              { source: "import", importer: importer.path, changedFile: change.path, names: importer.mentions, triggers: triggerKeys(change, importer.mentions) },
              `import:${importer.path}<${change.path}`,
            );
          }
        }
      }
      reports.push({ source: "import", status: "ran", notes });
    }
  }
  checkpoint();

  // Occurrence: uses of a changed or removed name, outside the diff.
  if (!enabled("occurrence")) reports.push({ source: "occurrence", status: "disabled", notes: [] });
  else {
    const notes: string[] = [];
    const tools = createRepositoryToolExecutor(headRoot, undefined, undefined, "symbols");
    const changesOf = new Map<string, ImpactChangedFile[]>();
    for (const c of raw) for (const name of changedNames(c)) changesOf.set(name, [...(changesOf.get(name) ?? []), c]);
    const indexes = new Map<string, SymbolIndex | null>();
    const indexOf = async (path: string) => {
      if (!indexes.has(path)) {
        const lang = langForPath(path);
        const text = lang ? await readFile(join(headRoot, path), "utf8").catch(() => null) : null;
        indexes.set(path, lang && text !== null ? await indexSymbols(text, lang).catch(() => null) : null);
      }
      return indexes.get(path) ?? null;
    };
    let truncated = 0;
    let incomplete = 0;
    for (const name of [...changesOf.keys()].sort()) {
      checkpoint();
      const answer = JSON.parse(await tools.execute("find_references", JSON.stringify({ symbol: name, limit: 100 }))) as {
        ok: boolean;
        references?: { path: string; line: number; kind: "declaration" | "use" | "match"; support: "syntax" | "lexical" }[];
        truncated?: boolean;
        scanComplete?: boolean;
      };
      if (!answer.ok) {
        if (answer.scanComplete === false) incomplete += 1;
        continue;
      }
      if (answer.truncated) truncated += 1;
      const triggers = changesOf.get(name)!.flatMap((c) => triggerKeys(c, [name]));
      for (const ref of answer.references ?? []) {
        if (ref.kind === "declaration") continue;
        if (byPath.has(ref.path) && within(next.get(ref.path), ref.line)) continue;
        const index = await indexOf(ref.path);
        const symbol = index ? enclosing(index, ref.line) : null;
        if (touched(ref.path, symbol, null)) continue;
        add(
          { path: ref.path, symbol, lines: null, key: unitKey(ref.path, symbol, null) },
          { source: "occurrence", name, line: ref.line, kind: ref.kind, support: ref.support, triggers },
          `name:${name}`,
        );
      }
    }
    if (truncated) notes.push(`${truncated} names had more uses than one search returns; the rest were not listed.`);
    if (incomplete) notes.push(`${incomplete} names could not be searched completely.`);
    reports.push({ source: "occurrence", status: "ran", notes });
  }

  const candidates: ReviewCandidate[] = [...drafts.values()].map((draft) => {
    const evidence = draft.evidence.map((e, i) => ({ ...e, fanOut: groupSize.get(draft.groups[i])!.size }) as CandidateEvidence);
    const sources = [...new Set(evidence.map((e) => e.source))].sort();
    return {
      id: createHash("sha256").update(`${snapshot.id}\0${draft.unit.key}`).digest("hex").slice(0, 16),
      unit: draft.unit,
      sources,
      triggers: [...new Set(evidence.flatMap((e) => e.triggers))].sort(),
      evidence,
      order: {
        sources: sources.length,
        fanOut: Math.min(...evidence.map((e) => e.fanOut)),
        granularity: draft.unit.symbol ? "symbol" : draft.unit.lines ? "lines" : "file",
        test: TEST_PATH.test(draft.unit.path),
      },
    };
  });
  candidates.sort((a, b) => compareCandidates(a, b));

  const reported = new Map(reports.map((r) => [r.source, r]));
  const changes: ChangedFile[] = raw.map((c) => {
    const unanalyzed: string[] = [];
    if (!c.symbols) unanalyzed.push("no declarations read (no grammar, or the file could not be parsed)");
    if (reported.get("import")?.status === "ran" && !c.symbols) unanalyzed.push("no import mentions searched");
    return { path: c.path, oldPath: c.oldPath ?? null, status: c.status, symbols: c.symbols, unanalyzed };
  });
  return {
    snapshot,
    changes,
    candidates,
    sources: (["shared-page", "import", "occurrence"] as const).map((s) => reported.get(s)!),
  };
}

/**
 * ADR-0070's order: sources, granularity, tests last, key. Fan-out is kept
 * as evidence and offered by `opts.fanOut` for comparison only: on the
 * stage-0 development cases it ranked six of eight found locations lower.
 */
export function compareCandidates(a: ReviewCandidate, b: ReviewCandidate, opts: { fanOut?: boolean } = {}): number {
  const grain = { symbol: 0, lines: 1, file: 2 } as const;
  return (
    b.order.sources - a.order.sources ||
    (opts.fanOut ? a.order.fanOut - b.order.fanOut : 0) ||
    grain[a.order.granularity] - grain[b.order.granularity] ||
    Number(a.order.test) - Number(b.order.test) ||
    (a.unit.key < b.unit.key ? -1 : a.unit.key > b.unit.key ? 1 : 0)
  );
}
