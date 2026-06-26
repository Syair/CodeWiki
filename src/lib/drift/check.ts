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

import { exec as execCb } from "node:child_process";
import { promisify } from "node:util";
import type { Frontmatter, Reference } from "@/lib/wiki/schema";
import { langForPath, resolveSymbol } from "./treesitter";
import { contentHash } from "./hash";
import { readProjectFile, sliceLines } from "./read-source";

const exec = promisify(execCb);

export type RefStatus = "fresh" | "stale" | "broken" | "unknown";

export type RefDrift = {
  ref: Reference;
  status: RefStatus;
  reason: string;
};

export type DriftReport = {
  state: RefStatus;
  refs: RefDrift[];
};

/** Frontmatter paths are posix-style; keep git output comparable. */
function posix(path: string): string {
  return path.replace(/\\/g, "/");
}

/**
 * Files changed between `sha` and the current working tree (staged,
 * unstaged, and committed changes all count). Null when there is no usable
 * git baseline — not a repo, or the recorded sha doesn't exist here.
 */
async function changedFilesSince(
  sha: string,
  cwd: string,
): Promise<Set<string> | null> {
  try {
    const { stdout } = await exec(`git diff --name-only ${sha}`, {
      cwd,
      maxBuffer: 10 * 1024 * 1024,
      // A hung git (network FS, lock contention) must not pin the request;
      // on timeout the catch below degrades to the no-baseline path.
      timeout: 30_000,
    });
    return new Set(
      stdout
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean)
        .map(posix),
    );
  } catch {
    return null;
  }
}

async function checkReference(
  ref: Reference,
  changed: Set<string> | null,
  cwd: string,
): Promise<RefDrift> {
  const file = await readProjectFile(cwd, ref.path);
  if (file.kind === "unsafe-path") {
    return { ref, status: "broken", reason: "Path escapes the project root." };
  }
  if (file.kind === "missing") {
    return { ref, status: "broken", reason: "File no longer exists." };
  }

  const fileChanged = changed ? changed.has(posix(ref.path)) : null;

  // Git optimization (ADR-0002): an untouched file can't have drifted.
  if (fileChanged === false) {
    return { ref, status: "fresh", reason: "File unchanged since generation." };
  }

  if (ref.kind === "file") {
    if (fileChanged) {
      return { ref, status: "stale", reason: "File changed since generation." };
    }
    return {
      ref,
      status: "unknown",
      reason: "File-level reference with no git baseline to compare against.",
    };
  }

  if (ref.kind === "lines") {
    const slice = sliceLines(file.text, ref.lines);
    if (slice === null) {
      return {
        ref,
        status: "broken",
        reason: `Line range ${ref.lines[0]}–${ref.lines[1]} is beyond the end of the file.`,
      };
    }
    if (ref.body_hash) {
      return contentHash(slice) === ref.body_hash
        ? { ref, status: "fresh", reason: "Cited lines match the captured hash." }
        : { ref, status: "stale", reason: "Content in the cited line range changed." };
    }
    if (fileChanged) {
      return {
        ref,
        status: "stale",
        reason: "File changed since generation; no captured hash for the cited lines.",
      };
    }
    return {
      ref,
      status: "unknown",
      reason: "No captured hash and no git baseline.",
    };
  }

  // kind === "symbol"
  const lang = langForPath(ref.path);
  if (!lang) {
    if (fileChanged) {
      return {
        ref,
        status: "stale",
        reason: "File changed since generation (language not supported for symbol-level check).",
      };
    }
    return {
      ref,
      status: "unknown",
      reason: "Language not supported for symbol-level check and no git baseline.",
    };
  }

  let resolved;
  try {
    resolved = await resolveSymbol(file.text, lang, ref.symbol);
  } catch {
    return {
      ref,
      status: "unknown",
      reason: "Symbol resolution failed unexpectedly.",
    };
  }
  if (!resolved) {
    return {
      ref,
      status: "broken",
      reason: `Symbol "${ref.symbol}" no longer resolves in this file.`,
    };
  }

  if (ref.body_hash) {
    if (contentHash(resolved.text) === ref.body_hash) {
      return {
        ref,
        status: "fresh",
        reason: "Symbol resolves and matches the captured hash.",
      };
    }
    const signatureIntact =
      !!ref.signature_hash &&
      contentHash(resolved.signature) === ref.signature_hash;
    return {
      ref,
      status: "stale",
      reason: signatureIntact
        ? "Symbol body changed since generation (signature intact)."
        : "Symbol signature and body changed since generation.",
    };
  }

  if (fileChanged) {
    return {
      ref,
      status: "stale",
      reason: "File changed since generation; no captured hash for this symbol.",
    };
  }
  return {
    ref,
    status: "unknown",
    reason: "Symbol resolves, but there is no captured hash and no git baseline.",
  };
}

const SEVERITY: Record<RefStatus, number> = {
  fresh: 0,
  unknown: 1,
  stale: 2,
  broken: 3,
};

/**
 * Roll a set of per-reference statuses up to a single page state — the worst
 * wins. In **coarse** mode (overview/Area pages, ADR-0022 COD-36) a per-citation
 * `stale` (a cited file was merely edited) is treated as `fresh`: a subsystem
 * overview loosely cites many files and would otherwise sit perpetually amber.
 * Structural breakage (`broken` — a cited file/symbol is gone) still counts.
 */
export function rollUpState(
  refs: readonly { status: RefStatus }[],
  coarse = false,
): RefStatus {
  return refs.reduce<RefStatus>((worst, r) => {
    const status = coarse && r.status === "stale" ? "fresh" : r.status;
    return SEVERITY[status] > SEVERITY[worst] ? status : worst;
  }, "fresh");
}

export async function checkPageDrift(
  frontmatter: Pick<Frontmatter, "references" | "generated_at_sha">,
  cwd: string,
  /** Optional pre-computed changed-file set, keyed per generated_at_sha —
   *  lets checkAllPages run one git diff per distinct sha, not per page. */
  changedCache?: Map<string, Set<string> | null>,
  /** Coarse roll-up for overview/Area pages (ADR-0022 COD-36). */
  opts?: { coarse?: boolean },
): Promise<DriftReport> {
  const sha = frontmatter.generated_at_sha;
  let changed: Set<string> | null;
  if (changedCache?.has(sha)) {
    changed = changedCache.get(sha)!;
  } else {
    changed = await changedFilesSince(sha, cwd);
    changedCache?.set(sha, changed);
  }

  const refs: RefDrift[] = [];
  for (const ref of frontmatter.references) {
    refs.push(await checkReference(ref, changed, cwd));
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
): Promise<PageDriftSummary[]> {
  const detailed = await checkAllPagesDetailed(cwd, wikiDir);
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
