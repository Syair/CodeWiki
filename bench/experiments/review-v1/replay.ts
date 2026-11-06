/**
 * Review v1, stage 0: exploratory candidate-discovery replay.
 *
 * For each case in cases.json it checks out `head` (code) and `before` (the
 * wiki snapshot, ADR-0059's in-repo shape keeps both in one history) as
 * detached worktrees, then asks three deterministic sources which unchanged
 * code a reviewer of before..head should look at:
 *
 * - `wiki`: Pages (content role only) that cite a unit the diff touched, and
 *   their other, untouched References. Body Citations when the body has any,
 *   else the stored frontmatter list, recorded per Page.
 * - `import`: ADR-0068's one-hop importers that mention a changed name, at the
 *   declarations the mention reaches (gatherImpactInput's closure).
 * - `occurrence`: `find_references` uses of a changed or removed name outside
 *   the diff, at their enclosing declaration. Name hits, not bindings.
 *
 * Exploratory and throwaway: this is the development set, and anything shared
 * moves into src/lib/review/ in stage 1. gold.json is read only after
 * discovery has produced its lists, and only to label hits.
 *
 *   node bench/experiments/review-v1/build.mjs && node .bench/review-v1-replay.mjs [--case ID]
 */

import { execFile as execFileCb } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import process from "node:process";
import { promisify } from "node:util";

import { createRepositoryToolExecutor } from "@/lib/agents/repository-tools";
import { acquireAnchor, type Anchor } from "@/lib/bench/anchor";
import { changedFiles, gatherImpactInput } from "@/lib/wiki/freshness/impact-io";
import { indexSymbols } from "@/lib/code/symbol-index";
import { langForPath } from "@/lib/code/treesitter";
import { deriveReferences } from "@/lib/wiki/page/citation-references";
import { roleOf, type Reference } from "@/lib/wiki/page/schema";
import { loadWikiPages } from "@/lib/wiki/store/wiki-pages";

const execFile = promisify(execFileCb);
const HERE = join("bench", "experiments", "review-v1");
const OUT_DIR = join(HERE, "replay");

type Case = { id: string; before: string; head: string; compare: "commits" | "merge-base"; wiki: "before" | "unavailable" };
type GoldLocation = { path: string; symbol: string | null };
type Gold = { id: string; locations: GoldLocation[] };

type Source = "wiki" | "import" | "occurrence";
type Provenance = { source: Source; reason: string; via: string[] };
type Candidate = { unit: string; path: string; symbol: string | null; sources: Provenance[] };

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFile("git", args, { cwd, maxBuffer: 64 * 1024 * 1024, windowsHide: true });
  return stdout;
}

/** New-side line ranges per changed path, and old-side ones per old path. */
async function hunks(root: string, before: string, head: string): Promise<{ next: Map<string, [number, number][]>; prev: Map<string, [number, number][]> }> {
  const out = await git(root, ["diff", "-U0", "-M", "--relative", before, head]);
  const next = new Map<string, [number, number][]>();
  const prev = new Map<string, [number, number][]>();
  let a = "";
  let b = "";
  for (const line of out.split("\n")) {
    if (line.startsWith("--- ")) a = line.slice(4).replace(/^a\//, "");
    else if (line.startsWith("+++ ")) b = line.slice(4).replace(/^b\//, "");
    else {
      const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
      if (!m) continue;
      const push = (map: Map<string, [number, number][]>, path: string, start: number, len: number) => {
        if (path === "/dev/null" || len === 0) return;
        const list = map.get(path) ?? [];
        list.push([start, start + len - 1]);
        map.set(path, list);
      };
      push(prev, a, Number(m[1]), m[2] === undefined ? 1 : Number(m[2]));
      push(next, b, Number(m[3]), m[4] === undefined ? 1 : Number(m[4]));
    }
  }
  return { next, prev };
}

const within = (ranges: [number, number][] | undefined, line: number) => (ranges ?? []).some(([s, e]) => line >= s && line <= e);
const overlaps = (ranges: [number, number][] | undefined, [s, e]: [number, number]) => (ranges ?? []).some(([a, b]) => a <= e && s <= b);
const bareOf = (symbol: string) => (symbol.includes(".") ? symbol.slice(symbol.lastIndexOf(".") + 1) : symbol);
const unitOf = (path: string, symbol: string | null, lines?: [number, number]) =>
  symbol ? `${path}#${symbol}` : lines ? `${path}#L${lines[0]}-${lines[1]}` : path;

/** The innermost declaration enclosing `line`, named as a Citation would name it. */
async function enclosing(root: string, path: string, line: number, cache: Map<string, Awaited<ReturnType<typeof indexSymbols>> | null>): Promise<string | null> {
  const lang = langForPath(path);
  if (!lang) return null;
  if (!cache.has(path)) {
    const text = await readFile(join(root, path), "utf8").catch(() => null);
    cache.set(path, text === null ? null : await indexSymbols(text, lang).catch(() => null));
  }
  const index = cache.get(path);
  if (!index) return null;
  let best: { name: string; span: number } | null = null;
  for (const [name, entries] of index) {
    for (const e of entries) {
      if (line < e.startLine || line > e.endLine) continue;
      const span = e.endLine - e.startLine;
      const named = e.container && !e.inBody ? `${e.container}.${name}` : name;
      if (!best || span < best.span) best = { name: named, span };
    }
  }
  return best?.name ?? null;
}

async function discover(c: Case, head: Anchor, before: Anchor | null) {
  const changes = await changedFiles(head.root, c.before, c.head);
  const { next, prev } = await hunks(head.root, c.before, c.head);
  const changedPaths = new Map(changes.map((ch) => [ch.path, ch]));
  const byOld = new Map(changes.filter((ch) => ch.oldPath).map((ch) => [ch.oldPath!, ch]));
  const touchedNames = (path: string) => {
    const ch = changedPaths.get(path) ?? byOld.get(path);
    if (!ch) return null;
    return ch.symbols ? new Set([...ch.symbols.changed, ...ch.symbols.added, ...ch.symbols.removed]) : "file";
  };
  /** Whether the diff touched a unit; `null` when the path did not change at all. */
  const touched = (path: string, symbol: string | null, lines?: [number, number]): boolean => {
    const names = touchedNames(path);
    if (names === null) return false;
    if (names === "file") return true;
    if (symbol) return names.has(bareOf(symbol)) || names.has(symbol) || (symbol.includes(".") && names.has(symbol.slice(0, symbol.indexOf("."))));
    if (lines) return overlaps(prev.get(path), lines) || overlaps(next.get(path), lines);
    return true; // a whole-file Reference to a changed file
  };

  const found = new Map<string, Candidate>();
  const add = (path: string, symbol: string | null, prov: Provenance, lines?: [number, number]) => {
    const unit = unitOf(path, symbol, lines);
    const cand = found.get(unit) ?? { unit, path, symbol, sources: [] };
    cand.sources.push(prov);
    found.set(unit, cand);
  };
  const notes: string[] = [];

  // wiki: Pages citing a touched unit, and their other References.
  const pageStats = { content: 0, skippedRole: 0, triggered: 0, bodyCitations: 0, frontmatterOnly: 0, mismatched: 0 };
  if (before && c.wiki === "before") {
    for (const page of await loadWikiPages(before.wikiDir)) {
      const fm = page.frontmatter;
      if (!fm) continue;
      if (roleOf(fm) !== "content") {
        pageStats.skippedRole += 1;
        continue;
      }
      pageStats.content += 1;
      const body = deriveReferences(page.body ?? "").references;
      const stored = fm.references ?? [];
      const refs: Reference[] = body.length ? body : stored;
      if (body.length) pageStats.bodyCitations += 1;
      else if (stored.length) pageStats.frontmatterOnly += 1;
      const keys = (rs: Reference[]) => new Set(rs.map((r) => unitOf(r.path, r.kind === "symbol" ? r.symbol : null, r.kind === "lines" ? r.lines : undefined)));
      if (body.length && stored.length) {
        const a = keys(body);
        const b = keys(stored);
        if (a.size !== b.size || [...a].some((k) => !b.has(k))) pageStats.mismatched += 1;
      }
      const isTouched = (r: Reference) => touched(r.path, r.kind === "symbol" ? r.symbol : null, r.kind === "lines" ? r.lines : undefined);
      const triggers = refs.filter(isTouched);
      if (!triggers.length) continue;
      pageStats.triggered += 1;
      const via = triggers.map((r) => unitOf(r.path, r.kind === "symbol" ? r.symbol : null, r.kind === "lines" ? r.lines : undefined));
      for (const r of refs) {
        if (isTouched(r)) continue;
        add(r.path, r.kind === "symbol" ? r.symbol : null, { source: "wiki", reason: `Page ${page.slug} also cites it (${body.length ? "body" : "frontmatter"})`, via }, r.kind === "lines" ? r.lines : undefined);
      }
    }
  } else notes.push("wiki: no wiki snapshot for this case");

  // import: one-hop importers that mention a changed name (ADR-0068 closure).
  const t0 = Date.now();
  const impact = await gatherImpactInput({ root: head.root, wikiDir: before?.wikiDir ?? join(head.root, ".codewiki"), before: c.before, after: c.head });
  const importMs = Date.now() - t0;
  if (impact.importers === null) notes.push("import: graph unavailable");
  if (impact.outsideGraph.length) notes.push(`import: ${impact.outsideGraph.length} changed files outside the graph`);
  for (const [changed, list] of impact.importers ?? []) {
    if (!changedPaths.has(changed)) continue; // hop two: recorded below, not a v1 source
    for (const imp of list) {
      if (!imp.mentions.length) continue;
      const decls = imp.affected?.length ? imp.affected : [null];
      for (const d of decls) {
        if (touched(imp.path, d)) continue;
        add(imp.path, d, { source: "import", reason: `imports ${changed} and names ${imp.mentions.join(", ")}`, via: [changed] });
      }
    }
  }
  const hopTwo = [...(impact.importers ?? [])].filter(([k]) => !changedPaths.has(k)).reduce((n, [, l]) => n + l.filter((i) => i.mentions.length).length, 0);

  // occurrence: uses of changed or removed names outside the diff.
  const exec = createRepositoryToolExecutor(head.root, undefined, undefined, "symbols");
  const names = [...new Set(changes.flatMap((ch) => (ch.symbols ? [...ch.symbols.changed, ...ch.symbols.removed] : [])))].sort();
  const occ = { names: names.length, truncated: 0, incomplete: 0, notFound: 0 };
  const decls = new Map<string, Awaited<ReturnType<typeof indexSymbols>> | null>();
  for (const name of names) {
    const raw = JSON.parse(await exec.execute("find_references", JSON.stringify({ symbol: name, limit: 100 }))) as {
      ok: boolean;
      references?: { path: string; line: number; kind: string; support: string }[];
      truncated?: boolean;
      scanComplete?: boolean;
      error?: string;
    };
    if (!raw.ok) {
      if (raw.scanComplete === false) occ.incomplete += 1;
      else occ.notFound += 1;
      continue;
    }
    if (raw.truncated) occ.truncated += 1;
    for (const ref of raw.references ?? []) {
      if (ref.kind === "declaration") continue;
      if (changedPaths.has(ref.path) && within(next.get(ref.path), ref.line)) continue;
      const decl = await enclosing(head.root, ref.path, ref.line, decls);
      if (touched(ref.path, decl)) continue;
      add(ref.path, decl, { source: "occurrence", reason: `${ref.support} ${ref.kind} of ${name} at line ${ref.line}`, via: [name] });
    }
  }

  return {
    touched,
    changes: changes.map((ch) => ({ path: ch.path, status: ch.status, oldPath: ch.oldPath ?? null, symbols: ch.symbols })),
    candidates: [...found.values()].sort((a, b) => b.sources.length - a.sources.length || a.unit.localeCompare(b.unit)),
    pageStats,
    occurrence: occ,
    importMs,
    hopTwoImporters: hopTwo,
    notes,
  };
}

/**
 * Label each gold location: whether it exists at head (a gold naming a symbol
 * the snapshot lacks is an authoring error to fix, never a miss), whether the
 * diff itself touched it (then a reviewer sees it in the diff, and no source
 * should list it), and which sources found it exactly or in the same file.
 */
async function label(cands: Candidate[], gold: Gold | undefined, root: string, touched: (path: string, symbol: string | null) => boolean) {
  if (!gold) return null;
  const decls = new Map<string, Awaited<ReturnType<typeof indexSymbols>> | null>();
  return Promise.all(
    gold.locations.map(async (g) => {
      let present: boolean | null = null;
      if (g.symbol) {
        await enclosing(root, g.path, 1, decls);
        const index = decls.get(g.path);
        present = index ? index.has(bareOf(g.symbol)) : null;
      }
      const exact = cands.filter((c) => c.path === g.path && g.symbol !== null && c.symbol !== null && (c.symbol === g.symbol || bareOf(c.symbol) === bareOf(g.symbol)));
      const file = cands.filter((c) => c.path === g.path);
      const by = (list: Candidate[]) => [...new Set(list.flatMap((c) => c.sources.map((s) => s.source)))].sort();
      return { location: g, present, inDiff: touched(g.path, g.symbol), exact: exact.length > 0, exactSources: by(exact), sameFile: file.length > 0, sameFileSources: by(file) };
    }),
  );
}

async function main() {
  const only = process.argv.includes("--case") ? process.argv[process.argv.indexOf("--case") + 1] : null;
  const repo = process.cwd();
  const cases = (JSON.parse(await readFile(join(HERE, "cases.json"), "utf8")) as { cases: Case[] }).cases.filter((c) => !only || c.id === only);
  await mkdir(OUT_DIR, { recursive: true });
  const rows = [];
  for (const c of cases) {
    const head = await acquireAnchor(repo, c.head);
    const before = c.wiki === "before" ? await acquireAnchor(repo, c.before) : null;
    try {
      const t = Date.now();
      const result = await discover(c, head, before);
      const ms = Date.now() - t;
      // Gold is opened only now, after discovery has returned.
      const golds = (JSON.parse(await readFile(join(HERE, "gold.json"), "utf8")) as { cases: Gold[] }).cases;
      const hits = await label(result.candidates, golds.find((g) => g.id === c.id), head.root, result.touched);
      const bySource = (s: Source) => result.candidates.filter((x) => x.sources.some((p) => p.source === s)).length;
      const row = {
        id: c.id,
        ms,
        changedFiles: result.changes.length,
        candidates: result.candidates.length,
        perSource: { wiki: bySource("wiki"), import: bySource("import"), occurrence: bySource("occurrence") },
        wikiOnly: result.candidates.filter((x) => x.sources.every((p) => p.source === "wiki")).length,
        hits,
        pageStats: result.pageStats,
        occurrence: result.occurrence,
        hopTwoImporters: result.hopTwoImporters,
        notes: result.notes,
      };
      rows.push(row);
      await writeFile(join(OUT_DIR, `${c.id}.json`), JSON.stringify({ case: c, ...row, changes: result.changes, list: result.candidates }, null, 2) + "\n");
      const shown = hits?.map((h) => `${h.location.path}#${h.location.symbol}${h.present === false ? " [ABSENT]" : ""}${h.inDiff ? " [in diff]" : ""}: exact=${h.exactSources.join("+") || "-"} file=${h.sameFileSources.join("+") || "-"}`);
      process.stdout.write(`${c.id}: ${row.candidates} candidates (wiki ${row.perSource.wiki}, import ${row.perSource.import}, occurrence ${row.perSource.occurrence}) in ${ms} ms\n  ${(shown ?? []).join("\n  ")}\n`);
    } finally {
      await head.release();
      await before?.release();
    }
  }
  await writeFile(join(OUT_DIR, "summary.json"), JSON.stringify(rows, null, 2) + "\n");
}

main().catch((err) => {
  process.stderr.write(`${err instanceof Error ? err.stack : String(err)}\n`);
  process.exit(1);
});
