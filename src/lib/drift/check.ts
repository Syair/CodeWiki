/**
 * View-time half of drift detection (ADR-0002). Classifies every Reference of
 * a page against the current working tree and rolls the page up to one of:
 *
 *   fresh   — every reference resolves and matches its captured hash
 *   stale   — everything still resolves, but cited content changed
 *   broken  — at least one reference no longer resolves at all
 *   unknown — we genuinely can't tell (no captured hash and no git baseline)
 *
 * Git is an optimization and a fallback, never the source of truth: files
 * untouched since `generated_at_sha` (including uncommitted edits — we diff
 * against the working tree) skip symbol resolution entirely, and references
 * generated before hash capture existed degrade to a file-level git answer
 * instead of lying about per-symbol freshness.
 */

import { systemGit, type GitPort } from "@/lib/git";
import type { Frontmatter, Reference } from "@/lib/wiki/schema";
import {
  langForPath,
  defaultSymbolResolver,
  type SymbolResolver,
} from "./treesitter";
import {
  classifyReference,
  rollUpState,
  type Detail,
  type RefDrift,
  type RefStatus,
  type SymbolResolution,
} from "./classify";
import { readProjectFile, sliceLines } from "./read-source";

// The drift rule and its roll-up live in classify.ts now (COD-45); re-export so
// existing importers (drift/index, the dashboard, repair) are unaffected.
export { rollUpState };
export type { RefDrift, RefStatus };

export type DriftReport = {
  state: RefStatus;
  refs: RefDrift[];
};

/** Frontmatter paths are posix-style; keep the changed-set lookups comparable. */
function posix(path: string): string {
  return path.replace(/\\/g, "/");
}

/**
 * Probe a symbol reference's current structural state. The orchestrator's one
 * optimization lives here: the resolver is invoked iff the file changed
 * (`fileChanged !== false`) — an untouched file is fresh by the git rule and
 * the classifier never inspects the resolution.
 */
async function probeSymbol(
  ref: Extract<Reference, { kind: "symbol" }>,
  text: string,
  fileChanged: boolean | null,
  resolver: SymbolResolver,
): Promise<Detail> {
  const lang = langForPath(ref.path);
  if (!lang) return { kind: "symbol", langSupported: false };
  if (fileChanged === false) {
    return { kind: "symbol", langSupported: true, resolution: { status: "skipped" } };
  }
  let resolution: SymbolResolution;
  try {
    const resolved = await resolver(text, lang, ref.symbol);
    resolution = resolved ? { status: "resolved", resolved } : { status: "gone" };
  } catch {
    resolution = { status: "failed" };
  }
  return { kind: "symbol", langSupported: true, resolution };
}

/**
 * Resolve a reference to a {@link Probe} — all the file I/O, line slicing, and
 * symbol resolution — then hand it to the pure {@link classifyReference} rule.
 * The orchestrator does effects; the rule decides the status.
 */
async function checkReference(
  ref: Reference,
  changed: Set<string> | null,
  cwd: string,
  resolver: SymbolResolver,
): Promise<RefDrift> {
  const file = await readProjectFile(cwd, ref.path);
  if (file.kind === "unsafe-path") return classifyReference(ref, { file: "unsafe-path" });
  if (file.kind === "missing") return classifyReference(ref, { file: "missing" });

  const fileChanged = changed ? changed.has(posix(ref.path)) : null;

  let detail: Detail;
  if (ref.kind === "file") {
    detail = { kind: "file" };
  } else if (ref.kind === "lines") {
    detail = { kind: "lines", slice: sliceLines(file.text, ref.lines) };
  } else {
    detail = await probeSymbol(ref, file.text, fileChanged, resolver);
  }

  return classifyReference(ref, { file: "ok", fileChanged, detail });
}

export async function checkPageDrift(
  frontmatter: Pick<Frontmatter, "references" | "generated_at_sha">,
  cwd: string,
  /** Optional pre-computed changed-file set, keyed per generated_at_sha —
   *  lets checkAllPages run one git diff per distinct sha, not per page. */
  changedCache?: Map<string, Set<string> | null>,
  /** Coarse roll-up for overview/Area pages (ADR-0022 COD-36); inject a fake
   *  SymbolResolver in tests (COD-45), and a fake GitPort for the baseline. */
  opts?: { coarse?: boolean; resolver?: SymbolResolver; git?: GitPort },
): Promise<DriftReport> {
  const resolver = opts?.resolver ?? defaultSymbolResolver;
  const git = opts?.git ?? systemGit;
  const sha = frontmatter.generated_at_sha;
  let changed: Set<string> | null;
  if (changedCache?.has(sha)) {
    changed = changedCache.get(sha)!;
  } else {
    changed = await git.changedFilesSince(cwd, sha);
    changedCache?.set(sha, changed);
  }

  const refs: RefDrift[] = [];
  for (const ref of frontmatter.references) {
    refs.push(await checkReference(ref, changed, cwd, resolver));
  }

  const state = rollUpState(refs, opts?.coarse ?? false);

  return { state, refs };
}

export type PageDriftSummary = {
  slug: string;
  state: RefStatus;
};

export type PageDriftDetail = {
  slug: string;
  /** Falls back to the slug when frontmatter can't be parsed. */
  title: string;
  type: string | null;
  generated_at_sha: string | null;
  state: RefStatus;
  refs: RefDrift[];
};

/**
 * The "check all" surface from ADR-0002: roll every page in the wiki up to
 * its drift state. Drives the sidebar's per-page freshness dots. Pages whose
 * frontmatter can't be parsed report "unknown" rather than failing the lot.
 */
export async function checkAllPages(
  cwd: string,
  wikiDir: string,
  opts?: { git?: GitPort },
): Promise<PageDriftSummary[]> {
  const detailed = await checkAllPagesDetailed(cwd, wikiDir, opts);
  return detailed.map(({ slug, state }) => ({ slug, state }));
}

/**
 * Full per-reference detail for every page — the drift dashboard's data
 * source. Same degradation rules as the rollup: a page that can't be parsed
 * reports "unknown" with no refs instead of failing the sweep.
 */
export async function checkAllPagesDetailed(
  cwd: string,
  wikiDir: string,
  opts?: { git?: GitPort },
): Promise<PageDriftDetail[]> {
  const { listSlugs, readPage } = await import("@/lib/wiki/read");
  const { splitPage } = await import("./frontmatter");
  const slugs = await listSlugs(wikiDir);
  const changedCache = new Map<string, Set<string> | null>();
  const out: PageDriftDetail[] = [];
  for (const slug of slugs) {
    try {
      const raw = await readPage(slug, wikiDir);
      const page = raw ? splitPage(raw.source) : null;
      if (!page) {
        out.push({
          slug,
          title: slug,
          type: null,
          generated_at_sha: null,
          state: "unknown",
          refs: [],
        });
        continue;
      }
      const report = await checkPageDrift(page.frontmatter, cwd, changedCache, {
        coarse: page.frontmatter.type === "overview",
        git: opts?.git,
      });
      out.push({
        slug,
        title: page.frontmatter.title,
        type: page.frontmatter.type,
        generated_at_sha: page.frontmatter.generated_at_sha,
        state: report.state,
        refs: report.refs,
      });
    } catch {
      out.push({
        slug,
        title: slug,
        type: null,
        generated_at_sha: null,
        state: "unknown",
        refs: [],
      });
    }
  }
  return out;
}
