/**
 * Wiki dir hygiene (ADR-0023 amendment, 2026-09-23): the git rules that keep a
 * wiki dir portable and its PRs mergeable, written into the wiki dir itself.
 *
 * A team keeps its wiki either in the code repository (`.codewiki/`) or as a
 * **Wiki repository** of its own, and every wiki update arrives by PR. Rules in
 * some parent repository's root `.gitignore` do not travel to the second shape,
 * so CodeWiki keeps a marked block in `<wiki>/.gitignore` and one in
 * `<wiki>/.gitattributes`. Patterns there are relative to the wiki dir, so the
 * same bytes work in both shapes.
 *
 *   - `.gitignore` ignores machine-local state: `/.cache/` (derived caches and
 *     the routing-map trust key), `/.locks/` (runtime locks), and `*.tmp`
 *     (atomic-write staging siblings a crash can orphan).
 *   - `.gitattributes` stores Pages and JSON as LF on every platform, whatever
 *     a contributor's `core.autocrlf`, and marks `index.json` as generated so
 *     review tools fold its diff.
 *
 * It never ignores `.survey.md` or `.clusters.json`: they are committed audit
 * trails (ADR-0011, ADR-0022).
 *
 * Only Publication writes add the block, so a wiki whose last write predates it
 * has none, and reads write under `.cache/` too. `ensureWikiCacheDir` therefore
 * makes `.cache/` ignore itself, and the cache writers create it through that.
 *
 * The rules are additive. A block is appended when absent; when present, only
 * its missing rules are inserted before its end marker. Nothing is ever removed
 * or reordered, inside or outside the block, so a user's own lines and edits
 * survive every Publication write. To override a rule, negate it after the
 * block.
 */

import { access, mkdir, readFile } from "node:fs/promises";
import { atomicReplace } from "@/lib/fs/atomic-file";
import {
  cacheDir,
  cacheGitignorePath,
  PAGE_FILE_EXTENSION,
  ROUTING_MAP_FILE,
  WIKI_ARTIFACTS,
  wikiArtifactPattern,
  wikiGitattributesPath,
  wikiGitignorePath,
} from "./layout";

/** Opening marker; matched by prefix so its trailing note can be reworded. */
export const HYGIENE_BLOCK_BEGIN = "# >>> codewiki";
export const HYGIENE_BLOCK_END = "# <<< codewiki";
const BEGIN_LINE =
  `${HYGIENE_BLOCK_BEGIN}: rules CodeWiki re-adds on every write; ` +
  "keep your own rules outside this block";

/** The manifest's machine-local artifacts (layout.ts), each never committed. */
export const WIKI_GITIGNORE_RULES: readonly string[] = WIKI_ARTIFACTS.filter(
  (artifact) => !artifact.committed,
).map(wikiArtifactPattern);

export const WIKI_GITATTRIBUTES_RULES: readonly string[] = [
  `*${PAGE_FILE_EXTENSION} text eol=lf`,
  "*.json text eol=lf",
  `/${ROUTING_MAP_FILE} linguist-generated`,
];

export type WikiDirHygieneResult = {
  /** Whether `.gitignore` was created or extended by this call. */
  gitignore: boolean;
  /** Whether `.gitattributes` was created or extended by this call. */
  gitattributes: boolean;
};

type LineSpan = { start: number; text: string };

/** Lines with their start offsets, so an insertion keeps every other byte. */
function lineSpans(text: string): LineSpan[] {
  const spans: LineSpan[] = [];
  let start = 0;
  for (;;) {
    const newline = text.indexOf("\n", start);
    const stop = newline === -1 ? text.length : newline;
    spans.push({ start, text: text.slice(start, stop).replace(/\r$/, "") });
    if (newline === -1) return spans;
    start = newline + 1;
  }
}

/**
 * Pure: `current` with the managed block holding every rule. Returns `current`
 * unchanged (the same string) when nothing is missing, which is what makes the
 * write idempotent. New lines follow the file's existing line ending, so a
 * CRLF file stays CRLF.
 */
export function withHygieneBlock(current: string, rules: readonly string[]): string {
  const eol = current.includes("\r\n") ? "\r\n" : "\n";
  const spans = lineSpans(current);
  const begin = spans.findIndex((line) => line.text.trimEnd().startsWith(HYGIENE_BLOCK_BEGIN));
  const end =
    begin === -1
      ? -1
      : spans.findIndex((line, index) => index > begin && line.text.trim() === HYGIENE_BLOCK_END);

  if (begin !== -1 && end !== -1) {
    const present = new Set(spans.slice(begin + 1, end).map((line) => line.text.trim()));
    const missing = rules.filter((rule) => !present.has(rule));
    if (missing.length === 0) return current;
    const at = spans[end]!.start;
    return current.slice(0, at) + missing.map((rule) => rule + eol).join("") + current.slice(at);
  }

  // No block, or an opening marker whose end was deleted: append a whole one.
  // Rules already present elsewhere in the file are repeated on purpose — a
  // duplicate git rule is harmless, and deciding a user's line is equivalent
  // to ours would make the block's contents depend on the user's.
  const block = [BEGIN_LINE, ...rules, HYGIENE_BLOCK_END].map((line) => line + eol).join("");
  if (current.length === 0) return block;
  const terminated = current.endsWith("\n") ? current : current + eol;
  return terminated + eol + block;
}

async function ensureBlock(
  path: string,
  rules: readonly string[],
  write = true,
): Promise<boolean> {
  let current = "";
  try {
    current = await readFile(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  const next = withHygieneBlock(current, rules);
  if (next === current) return false;
  if (write) await atomicReplace(path, next);
  return true;
}

/**
 * Make sure the wiki dir's `.gitignore` and `.gitattributes` carry CodeWiki's
 * rules. Idempotent: a wiki dir that already has them is not written at all.
 *
 * Called by the Publication integrators inside the wiki write lock (ADR-0047),
 * so it cannot race another CodeWiki writer's read-modify-write of the same
 * file. It runs before the routing-map rebuild on purpose: that rebuild writes
 * the trust key under `.cache/`, which should already be ignored.
 */
export async function ensureWikiDirHygiene(wikiDir: string): Promise<WikiDirHygieneResult> {
  await mkdir(wikiDir, { recursive: true });
  const gitignore = await ensureBlock(wikiGitignorePath(wikiDir), WIKI_GITIGNORE_RULES);
  const gitattributes = await ensureBlock(
    wikiGitattributesPath(wikiDir),
    WIKI_GITATTRIBUTES_RULES,
  );
  return { gitignore, gitattributes };
}

/**
 * What {@link ensureWikiDirHygiene} would write, without writing it: for
 * `codewiki pr --dry-run`, which must list the hygiene files a real run adds.
 */
export async function checkWikiDirHygiene(wikiDir: string): Promise<WikiDirHygieneResult> {
  const [gitignore, gitattributes] = await Promise.all([
    ensureBlock(wikiGitignorePath(wikiDir), WIKI_GITIGNORE_RULES, false),
    ensureBlock(wikiGitattributesPath(wikiDir), WIKI_GITATTRIBUTES_RULES, false),
  ]);
  return { gitignore, gitattributes };
}

/**
 * The integrators' form. Pages are the source of truth and are already on disk
 * when this runs, so a hygiene failure (a read-only `.gitignore`, say) is
 * reported rather than failing a write that succeeded; the next write retries.
 */
export async function ensureWikiDirHygieneBestEffort(
  wikiDir: string,
  context: string,
): Promise<void> {
  try {
    await ensureWikiDirHygiene(wikiDir);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    console.error(
      `[wiki-dir-hygiene] could not update ${wikiDir}'s .gitignore/.gitattributes after ${context}; ` +
        `the next write retries: ${detail}`,
    );
  }
}

/** `<wiki>/.cache/.gitignore`: everything in the directory, this file included. */
export const CACHE_DIR_GITIGNORE =
  "# Created by CodeWiki: machine-local caches, never committed (ADR-0023)\n*\n";

/**
 * Create `<wiki>/.cache/` so that it ignores itself, and return its path. The
 * cache writers keyed by the wiki dir go through here instead of a bare `mkdir`.
 *
 * The wiki dir's own block ignores `/.cache/` as well, but only a Publication
 * write adds that block, and reads write here too: a persisting Routing-map
 * load records its trust key (ADR-0013 amendment), and the import-graph read
 * caches its snapshot. On a wiki committed before the block existed, a fresh
 * clone's first read would otherwise leave `.cache/` untracked in `git status`.
 * A self-ignoring directory needs nothing outside itself, so a read still adds
 * no file git can see.
 *
 * Create-only: an existing ignore file is left as it is, even one a user
 * edited. Writing it is best-effort, because the cache write this precedes
 * matters more than hygiene; a failure costs only an untracked `.cache/` until
 * the next cache write retries.
 */
export async function ensureWikiCacheDir(wikiDir: string): Promise<string> {
  const dir = cacheDir(wikiDir);
  await mkdir(dir, { recursive: true });
  const ignore = cacheGitignorePath(wikiDir);
  try {
    await access(ignore);
  } catch {
    await atomicReplace(ignore, CACHE_DIR_GITIGNORE).catch(() => {});
  }
  return dir;
}
