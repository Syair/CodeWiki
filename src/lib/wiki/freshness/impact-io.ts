/**
 * The I/O half of impact analysis (COD-210). It gathers, for one revision
 * pair, what `planImpact` decides over:
 *
 * - what changed, symbol by symbol (tree-sitter at both revisions);
 * - which Pages cite what;
 * - the per-symbol drift verdict of every Page citing a changed file;
 * - who imports each changed file, and which changed names they use.
 *
 * The working tree at `root` must be checked out at `after`, with the wiki as
 * it stood at `before`. That is exactly what the benchmark's diff anchor
 * provides.
 */

import { readFile } from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";
import { isRevisionName, isSha, systemGit, type GitPort } from "@/lib/git";
import { toPosixPath } from "@/lib/util/path";
import { loadImportGraph } from "@/lib/wiki/code-graph/graph-source";
import { WIKI_DIR } from "@/lib/wiki/store/layout";
import { IMPORT_GRAPH_LANGS } from "@/lib/code/graph/imports";
import { loadWikiPages } from "@/lib/wiki/store/wiki-pages";
import { checkDriftForPaths } from "./affected";
import { contentHash } from "@/lib/code/hash";
import { indexSymbols, selectDeclaration } from "@/lib/code/symbol-index";
import type { ResolvedSymbol } from "@/lib/code/symbol";
import { langForPath } from "@/lib/code/treesitter";
import {
  planImpact,
  resolveImpactPolicy,
  type ChangedFile,
  type DirectState,
  type ImpactPage,
  type ImpactPlan,
  type ImpactPolicy,
  type Importer,
} from "./impact";

/**
 * A revision name (`origin/main`, `HEAD~3`, a sha) resolved to the full sha
 * of the commit it names. Anything shaped like an option is refused before
 * git sees it, and a name that resolves to no commit is told apart from git
 * failing to answer.
 */
export async function resolveRevision(
  root: string,
  revision: string,
  git: GitPort = systemGit,
): Promise<string> {
  if (!isRevisionName(revision)) throw new Error(`"${revision}" is not a revision`);
  const resolved = await git.resolveCommit(root, revision);
  if (!resolved.ok) {
    throw new Error(
      resolved.cause === "git-timed-out"
        ? `git did not answer in time while resolving "${revision}"`
        : `git could not resolve "${revision}" (is ${root} in a git repository?)`,
    );
  }
  if (resolved.value === null) throw new Error(`"${revision}" names no commit in this repository`);
  return resolved.value;
}

type Declaration = { hash: string; containers: Set<string> };
type DeclarationSnapshot = {
  grouped: Map<string, Declaration>;
  referenceHash: (symbol: string) => string | null | undefined;
};

/**
 * One left-to-right pass: a string or template literal is matched first and
 * kept whole, so a `/*`, `//` or `#` inside it (`"src/*"`, `` `file:///x` ``,
 * `"Issue #1"`) opens no comment. Single- and double-quoted strings stop at a
 * line end, so a quote the pass misreads (one inside a regex literal) can
 * swallow no more than its line. `//` after a backslash or a colon stays: the
 * tail of a regex literal (`/https?:\/\//`) or a URL in JSX text.
 */
const C_LIKE_LEXEME =
  /("(?:\\[\s\S]|[^"\\\n])*"|'(?:\\[\s\S]|[^'\\\n])*'|`(?:\\[\s\S]|[^`\\])*`)|(?<!\\)\/\*[\s\S]*?\*\/|(?<![\\:])\/\/[^\n]*/g;
const PYTHON_LEXEME =
  /("""[\s\S]*?"""|'''[\s\S]*?'''|"(?:\\[\s\S]|[^"\\\n])*"|'(?:\\[\s\S]|[^'\\\n])*')|#[^\n]*/g;

/**
 * A declaration's text without comments, for comparison only. A comment-only
 * edit changes no behavior: rewording `GitPort`'s doc comments must not count
 * as a change to every caller of the git port. The cut is lexical and errs
 * toward keeping text, since a comment kept only costs a spurious change while
 * code cut hides a real one. Its limits: regex literals are not recognized, and
 * a template literal nesting another template inside `${…}` is paired
 * naively, so a comment marker there may be read as code or as a comment.
 */
export function withoutComments(text: string, lang: string): string {
  return text.replace(lang === "python" ? PYTHON_LEXEME : C_LIKE_LEXEME, (_match, literal?: string) => literal ?? "");
}

/**
 * Every declaration's text hash under its name, joined where a name repeats,
 * and what encloses it. `source` is null for a side the file does not exist
 * on, which declares nothing; null comes back when the file cannot be read
 * as symbols at all.
 */
async function declarations(source: string | null, path: string): Promise<DeclarationSnapshot | null> {
  const lang = langForPath(path);
  if (!lang) return null;
  try {
    const index = source === null ? new Map<string, ResolvedSymbol[]>() : await indexSymbols(source, lang);
    const grouped = new Map(
      [...index].map(([name, entries]) => [
        name,
        {
          hash: contentHash(entries.map((e) => withoutComments(e.text, lang)).join("\n")),
          // Only a member explains its container; a declaration inside a
          // function's body is part of that function's behavior.
          containers: new Set(entries.flatMap((e) => (e.container && !e.inBody ? [e.container] : []))),
        },
      ]),
    );
    const referenceHashes = new WeakMap<ResolvedSymbol, string>();
    return {
      grouped,
      referenceHash(symbol) {
        const match = selectDeclaration(index, symbol);
        if (!match) return null;
        if (match.ambiguous) return undefined;
        const qualifier = symbol.split(".").at(-2);
        if (qualifier && match.container !== qualifier) return null;
        let hash = referenceHashes.get(match);
        if (hash === undefined) {
          hash = contentHash(match.text);
          referenceHashes.set(match, hash);
        }
        return hash;
      },
    };
  } catch {
    return null;
  }
}

/**
 * Attribute a change to the most specific declarations it touched. An object
 * literal or class whose text changed only because one member did is not
 * itself the change: `systemGit` holds dozens of methods, and naming it would
 * reach every importer of the git port. A container stays when nothing inside
 * it explains the change, and a function is never explained by what its body
 * declares: `budgetedAgent` changed when the `invoke` it returns did.
 */
export function mostSpecific(
  names: { changed: string[]; added: string[]; removed: string[] },
  containerOf: (name: string) => ReadonlySet<string>,
): { changed: string[]; added: string[]; removed: string[] } {
  const touched = [...names.changed, ...names.added, ...names.removed];
  const explained = new Set<string>();
  for (const name of touched) for (const container of containerOf(name)) explained.add(container);
  return {
    changed: names.changed.filter((name) => !explained.has(name)),
    added: names.added,
    removed: names.removed,
  };
}

type ChangeSide = { path: string; source: string | null };
export type CompareSymbolReference = (symbol: string, requireBefore?: boolean) => "changed" | "unchanged" | "ambiguous";

/** Compare two already-read sides, where null source denotes an absent file. */
export async function compareChangedDeclarations(before: ChangeSide, after: ChangeSide): Promise<{
  symbols: NonNullable<ChangedFile["symbols"]>; referenceChange: CompareSymbolReference;
} | null> {
  const [then, now] = await Promise.all([
    declarations(before.source, before.path),
    declarations(after.source, after.path),
  ]);
  if (!then || !now) return null;
  const { grouped: older } = then;
  const { grouped: newer } = now;
  const changed: string[] = [];
  const added: string[] = [];
  const removed: string[] = [];
  for (const name of new Set([...older.keys(), ...newer.keys()])) {
    const a = older.get(name);
    const b = newer.get(name);
    if (a === undefined) added.push(name);
    else if (b === undefined) removed.push(name);
    else if (a.hash !== b.hash) changed.push(name);
  }
  const symbols = mostSpecific(
    { changed: changed.sort(), added: added.sort(), removed: removed.sort() },
    (name) => new Set([...(older.get(name)?.containers ?? []), ...(newer.get(name)?.containers ?? [])]),
  );
  return {
    symbols,
    referenceChange(symbol, requireBefore = false) {
      // The refresh planner's minimal names drop containers and combine
      // same-named declarations. A citation needs the exact resolved anchor.
      const prior = then.referenceHash(symbol);
      const next = now.referenceHash(symbol);
      if (prior === undefined || next === undefined) return "ambiguous";
      if (requireBefore && prior === null) return "unchanged";
      return prior === next ? "unchanged" : "changed";
    },
  };
}

export async function compareChangedSymbols(before: ChangeSide, after: ChangeSide): Promise<ChangedFile["symbols"]> {
  return (await compareChangedDeclarations(before, after))?.symbols ?? null;
}

/**
 * The files that differ between two revisions, under `root` and relative to
 * it, as References name them ({@link GitPort.changesBetween}), outside the
 * wiki dir `wiki` (relative to `root`; null when the wiki lies outside it and
 * so cannot appear in the diff). Past `limit` files no file is read: each
 * costs two blob reads and two parses, and a plan past `maxChangedFiles`
 * reads no symbol, so every entry comes back with `symbols: null`.
 */
export async function changedFiles(
  root: string,
  before: string,
  after: string,
  opts: { wiki?: string | null; limit?: number; git?: GitPort } = {},
): Promise<ChangedFile[]> {
  const { wiki = WIKI_DIR, limit = Infinity, git = systemGit } = opts;
  if (!isSha(before) || !isSha(after)) throw new Error("impact analysis needs two hex revisions");
  const diff = await git.changesBetween(root, before, after);
  if (!diff.ok) {
    throw new Error(
      diff.cause === "git-timed-out"
        ? `git did not list the changes between ${before} and ${after} in time`
        : `git could not list the changes between ${before} and ${after}`,
    );
  }
  const listed: Omit<ChangedFile, "symbols">[] = [];
  for (const change of diff.value) {
    const { path, oldPath } = change;
    if (wiki !== null && (path === wiki || path.startsWith(`${wiki}/`))) continue;
    // A copy leaves its source in place, but its content came from there, as a rename's did.
    const status: ChangedFile["status"] = change.status === "copied" ? "renamed" : change.status;
    listed.push({ path, status, ...(oldPath ? { oldPath } : {}) });
  }
  if (listed.length > limit) return listed.map((entry) => ({ ...entry, symbols: null }));
  // One side of the change, as symbols. A side the file is absent from
  // declares nothing; a read git could not answer is not an empty file, since
  // every declaration would then count as added or removed and a transient
  // failure would read as a code change.
  const side = async (absent: boolean, sha: string, path: string) => {
    if (absent) return { path, source: null };
    const blob = await git.showFileAtSha(root, sha, path);
    return blob.ok ? { path, source: blob.value } : null;
  };
  const out: ChangedFile[] = [];
  for (const { path, status, oldPath } of listed) {
    const [then, now] = await Promise.all([
      side(status === "added", before, oldPath ?? path),
      side(status === "deleted", after, path),
    ]);
    const symbols = then && now ? await compareChangedSymbols(then, now) : null;
    out.push({ path, status, ...(oldPath ? { oldPath } : {}), symbols });
  }
  return out;
}

function mentions(text: string, names: readonly string[]): string[] {
  return names.filter((name) => new RegExp(`(?<![\\w$])${name.replace(/[$]/g, "\\$")}(?![\\w$])`).test(text));
}

const IDENTIFIER = /[A-Za-z_$][\w$]*/g;

/**
 * Which of `searched` reach each of a file's declarations, directly or by way
 * of the file's other declarations: a fixed point over "D names E, so D
 * inherits what reaches E". Identifiers are read lexically, the same way
 * {@link mentions} reads them. A declaration does not inherit through its own
 * name, and the loop stops once nothing grows, at most once per declaration.
 */
export function declarationReach(
  declarations: ReadonlyMap<string, string>,
  searched: readonly string[],
): Map<string, Set<string>> {
  const wanted = new Set(searched);
  const named = new Map<string, Set<string>>();
  const reach = new Map<string, Set<string>>();
  for (const [name, text] of declarations) {
    const ids = new Set(text.match(IDENTIFIER) ?? []);
    named.set(name, ids);
    reach.set(name, new Set([...ids].filter((id) => wanted.has(id))));
  }
  for (let round = 0; round < declarations.size; round += 1) {
    let grew = false;
    for (const [name, ids] of named) {
      const into = reach.get(name)!;
      for (const id of ids) {
        if (id === name) continue;
        const from = reach.get(id);
        if (!from) continue;
        for (const value of from) {
          if (!into.has(value)) {
            into.add(value);
            grew = true;
          }
        }
      }
    }
    if (!grew) break;
  }
  return reach;
}

type ImpactInput = {
  changes: ChangedFile[];
  pages: ImpactPage[];
  importers: Map<string, Importer[]> | null;
  outsideGraph: string[];
};

/**
 * Everything `planImpact` needs. `importers` is null when the import graph
 * could not be built, which the plan treats as an incomplete analysis. Past
 * `maxChangedFiles` changed files only the listing and the Pages' References
 * are read, which is all the plan's fallback to `file` looks at.
 */
export async function gatherImpactInput(input: {
  root: string;
  wikiDir: string;
  before: string;
  after: string;
  maxChangedFiles?: number;
  git?: GitPort;
}): Promise<ImpactInput> {
  const { root, wikiDir, git = systemGit } = input;
  // The wiki dir, as a path under root; outside root it cannot appear in the diff.
  const wiki = toPosixPath(relative(root, wikiDir));
  const limit = input.maxChangedFiles ?? Infinity;
  const changes = await changedFiles(root, input.before, input.after, {
    wiki: wiki && !wiki.startsWith("..") && !isAbsolute(wiki) ? wiki : null,
    limit,
    git,
  });
  const changedPaths = [...new Set(changes.flatMap((c) => (c.oldPath ? [c.path, c.oldPath] : [c.path])))];

  const loaded = await loadWikiPages(wikiDir);
  const refsOf = (page: (typeof loaded)[number]) =>
    (page.frontmatter?.references ?? []).map((ref) =>
      ref.kind === "symbol" ? { path: ref.path, symbol: ref.symbol } : { path: ref.path },
    );
  if (changes.length > limit) {
    return {
      changes,
      pages: loaded.flatMap((page) =>
        page.frontmatter ? [{ slug: page.slug, id: page.id, refs: refsOf(page), direct: null }] : [],
      ),
      importers: null,
      outsideGraph: [],
    };
  }
  const drift = changedPaths.length ? await checkDriftForPaths({ cwd: root, wikiDir }, changedPaths, { git }) : null;
  const directBySlug = new Map<string, DirectState>(
    drift?.ok ? drift.pages.map((page) => [page.slug, page.state]) : [],
  );
  // Read per Reference, as `prepareRefresh` reads them, over the References
  // to changed files the drift check rolled up; a Page's other citations are
  // assumed to stand as they did.
  const refreshableBySlug = new Map(
    drift?.ok
      ? drift.pages.map((page) => [
          page.slug,
          page.refs.some((r) => r.status === "stale") &&
            !page.refs.some((r) => r.status === "broken" || r.status === "unknown"),
        ])
      : [],
  );
  const staleBySlug = new Map(
    drift?.ok
      ? drift.pages.map((page) => [
          page.slug,
          page.refs
            .filter((r) => r.status === "stale" || r.status === "broken")
            .map((r) => (r.ref.kind === "symbol" ? { path: r.ref.path, symbol: r.ref.symbol } : { path: r.ref.path })),
        ])
      : [],
  );
  const touchedNames = [
    ...new Set(changes.flatMap((c) => (c.symbols ? [...c.symbols.changed, ...c.symbols.removed, ...c.symbols.added] : []))),
  ];
  const pages: ImpactPage[] = loaded.flatMap((page) =>
    page.frontmatter
      ? [
          {
            slug: page.slug,
            id: page.id,
            refs: refsOf(page),
            direct: directBySlug.get(page.slug) ?? (drift && !drift.ok ? "unknown" : null),
            ...(staleBySlug.has(page.slug)
              ? { staleRefs: staleBySlug.get(page.slug)!, mentions: mentions(page.body ?? "", touchedNames) }
              : {}),
            // A failed drift check leaves it unknown; a Page with no drift row
            // cites no changed file, so this change gave a Refresh nothing.
            ...(drift && !drift.ok ? {} : { refreshable: refreshableBySlug.get(page.slug) ?? false }),
          },
        ]
      : [],
  );

  let importers: Map<string, Importer[]> | null = null;
  let outsideGraph: string[] = [];
  // An unavailable graph, or an importer whose bytes could not be read, leaves
  // dependents unsearched, and the plan broadens on that (`graph-unavailable`).
  // Anything else thrown while searching is a fault and propagates as one: a
  // bug must not read as an incomplete analysis.
  const graph = await loadImportGraph({ cwd: root, wikiDir: null, git }).catch(() => null);
  if (graph) {
    // Edges come only from files in a language whose imports the graph
    // resolves, and point only at its nodes: anything else has no importer
    // the graph could name.
    const nodes = new Set(graph.nodes);
    outsideGraph = changes
      .filter((c) => {
        const lang = langForPath(c.path);
        return !nodes.has(c.path) || lang === null || !IMPORT_GRAPH_LANGS.has(lang);
      })
      .map((c) => c.path);
    const reverse = new Map<string, string[]>();
    for (const edge of graph.edges) {
      const list = reverse.get(edge.to) ?? [];
      list.push(edge.from);
      reverse.set(edge.to, list);
    }
    const found = new Map<string, Importer[]>();
    const unreadable: string[] = [];
    const cited = new Map<string, Set<string>>();
    for (const page of pages) {
      for (const ref of page.refs) {
        if (!ref.symbol) continue;
        const set = cited.get(ref.path) ?? new Set<string>();
        set.add(ref.symbol);
        cited.set(ref.path, set);
      }
    }
    const describe = async (path: string, searched: readonly string[]): Promise<Importer> => {
      const text = await readFile(join(root, path), "utf8").catch(() => null);
      if (text === null) {
        // Read as empty, it would mention nothing, and a dependent would be
        // dropped for want of bytes rather than for want of a mention.
        unreadable.push(path);
        return { path, mentions: [], symbolMentions: {} };
      }
      const used = mentions(text, searched);
      const lang = langForPath(path);
      if (!lang || !used.length) return { path, mentions: used, symbolMentions: {} };
      const index = await indexSymbols(text, lang).catch(() => null);
      if (!index) return { path, mentions: used, symbolMentions: {} };
      const reach = declarationReach(
        new Map([...index].map(([name, entries]) => [name, entries.map((e) => e.text).join("\n")])),
        used,
      );
      const symbolMentions: Record<string, string[]> = {};
      const symbolReach: Record<string, string[]> = {};
      for (const symbol of cited.get(path) ?? []) {
        const bare = symbol.includes(".") ? symbol.slice(symbol.lastIndexOf(".") + 1) : symbol;
        const entries = index.get(bare);
        if (!entries) continue;
        symbolMentions[symbol] = mentions(entries.map((e) => e.text).join("\n"), used);
        symbolReach[symbol] = [...(reach.get(bare) ?? [])].sort();
      }
      const affected = [...reach.entries()].filter(([, from]) => from.size > 0).map(([name]) => name).sort();
      return { path, mentions: used, symbolMentions, symbolReach, affected };
    };
    // Two hops at most: the importers of changed files, and theirs. A hop-two
    // importer is searched for the names its hop-one file was searched for,
    // plus that file's declarations the change reached.
    let frontier = new Map<string, string[]>();
    // The names each path's importers were described with. A changed file
    // reached again at the next hop is searched for the union, so the names
    // the upstream change reached are found in its importers too.
    const searchedFor = new Map<string, string[]>();
    for (const change of changes) {
      const changed = change.symbols ? [...change.symbols.changed, ...change.symbols.removed] : [];
      if (changed.length) frontier.set(change.path, [...new Set(changed)].sort());
    }
    for (let hop = 0; hop < 2; hop += 1) {
      const next = new Map<string, string[]>();
      for (const [path, wanted] of frontier) {
        const prior = searchedFor.get(path);
        if (prior && wanted.every((name) => prior.includes(name))) continue;
        const searched = prior ? [...new Set([...prior, ...wanted])].sort() : wanted;
        const list = await Promise.all((reverse.get(path) ?? []).sort().map((from) => describe(from, searched)));
        found.set(path, list);
        searchedFor.set(path, searched);
        for (const importer of list) {
          if (!importer.mentions.length) continue;
          const carried = new Set([...(next.get(importer.path) ?? []), ...importer.mentions, ...(importer.affected ?? [])]);
          next.set(importer.path, [...carried].sort());
        }
      }
      frontier = next;
    }
    if (unreadable.length === 0) importers = found;
    else outsideGraph = [];
  }
  return { changes, pages, importers, outsideGraph };
}

/**
 * The plan for the committed changes between two resolved revisions, read
 * from the checkout at `target.cwd` (which should be at `after`), under the
 * production policy unless one is given. The policy's changed-file ceiling
 * bounds the reading too, not only the plan.
 */
export async function planBetween(
  target: { cwd: string; wikiDir: string },
  before: string,
  after: string,
  policy?: Partial<ImpactPolicy>,
  git: GitPort = systemGit,
): Promise<ImpactPlan> {
  const { maxChangedFiles } = resolveImpactPolicy(policy);
  const input = await gatherImpactInput({ root: target.cwd, wikiDir: target.wikiDir, before, after, maxChangedFiles, git });
  return planImpact({ revision: { before, after }, ...input, ...(policy ? { policy } : {}) });
}
