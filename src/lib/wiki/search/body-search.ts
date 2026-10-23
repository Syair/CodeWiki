/**
 * **Page-body search** — the prose half of reader search.
 *
 * Every other retrieval surface matches *metadata*: the command palette indexes
 * titles, H2 headings, and cited Reference labels (`search-index.ts`),
 * query-based *find related* matches titles alone (`find-related.ts`), and
 * **Capability search** matches the authored intent-prose on frontmatter
 * (`capability-search.ts`). None of them reads a Page body, so the wiki's
 * largest artifact — the authored prose itself — was reachable only by Ctrl-F
 * on a Page the reader had already found.
 *
 * This closes that gap lexically, deliberately: it is the same
 * every-token-must-match rule the palette already applies to titles, run over
 * prose blocks. Recall, not synthesis — an Agent answering questions *across*
 * Pages is a separate concern that would consume this as its retrieval layer.
 *
 * **Agents ask in sentences; the palette is typed one word at a time.** The
 * AND rule is right per keystroke — a partial match while typing is noise —
 * but it makes a whole question ("how does drift decide a page is stale")
 * return nothing, because no block contains "how", "does" *and* "decide".
 * Measured on the dogfood wiki, that empty result sent an Agent straight back
 * to grep. So the Agent surfaces (`search_wiki` on the Live endpoint, Ask) opt
 * into a **relaxed fallback**: when the strict pass misses, blocks matching
 * *some* tokens are ranked by the rarity-weighted set of tokens they cover,
 * and each hit reports the tokens it is `missing` so a partial match is never
 * mistaken for a full one. The palette route keeps the strict rule.
 *
 * It stays **server-side** because the corpus cannot ship to the client the way
 * the metadata index does. That index is capped at 512 KB precisely so the
 * palette can hold it in memory and rescore it per keystroke; the prose behind
 * it on this repo is ~1 MB extracted (2.3 MB of raw MDX) against a 335 KB
 * metadata index — past the cap, and growing with every Page written.
 *
 * **Blocks, not Pages, are the unit.** A hit carries the H2 it sits under, so a
 * result deep-links to the passage rather than the top of the Page — and only
 * the best block per Page is returned, because a Page matching in six
 * paragraphs is one answer to "where is this written", not six.
 */

import { resolve } from "node:path";
import { pageCorpusFingerprint } from "./search-index";
import { foldCase } from "@/lib/wiki/render/text-fold";
import { loadWikiPages, type LoadedPage } from "@/lib/wiki/page/wiki-pages";

/** Default characters of context returned around a match. */
const DEFAULT_PASSAGE_CHARS = 180;
/** Default number of Pages a query answers with. */
const DEFAULT_LIMIT = 8;
/** Longest query accepted; beyond this the tokens are noise, not intent. */
export const MAX_BODY_QUERY_CHARS = 200;
/**
 * Occurrences scanned per token per block. The sliding window itself is linear,
 * but every occurrence is sorted, and a stop-word-ish token in a long block
 * contributes positions without improving the ranking it feeds. Capping can
 * widen a reported span, never change which blocks match — matching is set
 * membership, and the first occurrence of each token always counts.
 */
const MAX_OCCURRENCES_PER_TOKEN = 64;
/**
 * Body corpora retained across requests. Far fewer targets than the metadata
 * index keeps (32): these documents hold the complete prose of every Page, so
 * one entry is roughly the size of the wiki itself.
 */
const CORPUS_CACHE_MAX_TARGETS = 4;

/** One searchable prose block: a paragraph, plus the H2 it sits under. */
export type ProseBlock = {
  /** Enclosing H2, or null for prose above the first one. */
  heading: string | null;
  /** Normalized, display-ready prose — what a passage is sliced from. */
  text: string;
  /**
   * `text` case-folded to the same length (see `text-fold.ts`). Precomputed
   * because it is what every query matches against: folding the whole corpus
   * per keystroke was the one avoidable cost on this path.
   */
  fold: string;
};

/** A Page reduced to what body search reads. */
export type PageBodyDocument = {
  id: string | null;
  slug: string;
  title: string;
  blocks: ProseBlock[];
};

/** One Page's best matching passage. */
export type BodyHit = {
  id: string | null;
  slug: string;
  pageTitle: string;
  /** The H2 the passage sits under; null ⇒ link to the top of the Page. */
  heading: string | null;
  /** Match in context, elided at both ends where the block continues. */
  passage: string;
  /**
   * Query tokens (case-folded) the passage does *not* contain. Always empty on
   * a strict match; non-empty only when the relaxed fallback produced the hit,
   * so a caller can tell a full answer from a partial one.
   */
  missing: string[];
};

/**
 * `<Tag`, `</Tag`, `<Tag/>` — but not `Map<string, number>` or `n < 10`. The
 * `$` alternative matches a tag whose attributes begin on the next line, which
 * is how the longer components are authored.
 */
const TAG_OPENING = /^<\/?[A-Za-z][A-Za-z0-9.]*(?:[\s/>]|$)/;

/**
 * Remove JSX/HTML tags from an MDX body while leaving inline-code content
 * intact, scanning the body **whole** rather than line by line.
 *
 * Both properties are load-bearing, and a per-line `/<[^>]*>/` regex has
 * neither:
 *
 *   - Tags routinely span lines. `<AtAGlance purpose="…"` with its attributes
 *     on following lines is the house style for several components, and a
 *     line-local regex never sees the closing `>` — so the raw markup survives
 *     into the corpus and is served back to the reader inside a passage.
 *   - Angle brackets appear constantly *inside* inline code — `` `<CrossLink>` ``,
 *     `` `Record<PageType, string>` ``, `` `<slug>--<id>.mdx` `` — and a regex
 *     cannot tell those from markup. Eating them silently deletes the exact
 *     symbol names a reader is most likely to search for.
 *
 * So inline-code spans are copied through verbatim (minus their backticks) and
 * tag removal only applies outside them, gated on {@link TAG_OPENING} so a
 * generic type or a less-than in prose is left alone.
 *
 * **Backticks pair within a line, tags span lines.** That asymmetry is the
 * whole design: an inline-code span cannot cross a newline in Markdown, so
 * pairing them per line makes one stray backtick — in prose, in an attribute,
 * anywhere — cost that line and nothing else. Pairing across the document
 * instead lets a single unmatched backtick open a span that swallows every tag
 * after it, which is not a hypothetical: it left raw markup in hundreds of
 * blocks on this repo's own wiki. An unclosed *tag*, by contrast, is carried
 * across lines deliberately, and released at the next blank line so a
 * malformed one cannot eat the rest of the Page.
 *
 * This is why `scannableBodyLines` (validate.ts) is not reused here: it strips
 * inline-code *content*, which is precisely what prose search must keep.
 */
function stripMarkupOutsideCode(body: string): string {
  const out: string[] = [];
  let insideTag = false;

  for (const line of body.split(/\r?\n/)) {
    // A blank line ends any paragraph, so it also ends a tag we never saw
    // closed — the bound on how far one malformed tag can reach.
    if (line.trim() === "") {
      insideTag = false;
      out.push("");
      continue;
    }

    let kept = "";
    let index = 0;
    while (index < line.length) {
      if (insideTag) {
        const close = line.indexOf(">", index);
        if (close === -1) break;
        insideTag = false;
        index = close + 1;
        continue;
      }

      const character = line[index];

      if (character === "`") {
        let ticks = 0;
        while (line[index + ticks] === "`") ticks++;
        const fence = "`".repeat(ticks);
        const close = line.indexOf(fence, index + ticks);
        if (close === -1) {
          // Unterminated on this line — treat the backticks as literal text.
          kept += line.slice(index, index + ticks);
          index += ticks;
          continue;
        }
        kept += line.slice(index + ticks, close);
        index = close + ticks;
        continue;
      }

      if (character === "<") {
        const close = line.indexOf(">", index + 1);
        const candidate = close === -1 ? line.slice(index) : line.slice(index, close + 1);
        if (TAG_OPENING.test(candidate)) {
          if (close === -1) {
            insideTag = true;
            break;
          }
          index = close + 1;
          continue;
        }
      }

      kept += character;
      index++;
    }
    out.push(kept);
  }
  return out.join("\n");
}

/** Blank fenced code so it neither matches nor joins the prose around it. */
function withoutFencedCode(body: string): string {
  const lines: string[] = [];
  let fenced = false;
  for (const line of body.split(/\r?\n/)) {
    if (/^\s*(?:```|~~~)/.test(line)) {
      fenced = !fenced;
      lines.push("");
      continue;
    }
    lines.push(fenced ? "" : line);
  }
  return lines.join("\n");
}

/** A table row's cells, or null when the line is not one. */
function tableCells(line: string): string[] | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith("|")) return null;
  return trimmed
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map((cell) => cell.trim());
}

/** `| --- | :--: |` — alignment scaffolding, never prose. */
function isSeparatorRow(cells: readonly string[]): boolean {
  return cells.every((cell) => cell === "" || /^:?-+:?$/.test(cell));
}

/**
 * Normalize one Markdown line into the prose actually searched and shown.
 * Markup carrying no prose meaning is removed so a passage reads as a sentence
 * rather than as source. Tags and inline-code fences are already gone by the
 * time a line gets here (see {@link stripMarkupOutsideCode}).
 *
 * `_` survives, unlike the other emphasis markers, because `snake_case`
 * identifiers appear in this prose far more often than underscore italics, and
 * mangling them would break the searches most worth serving.
 */
function normalizeProse(line: string): string {
  return line
    .replace(/^\s*>\s?/, "")
    .replace(/^\s*[-*+]\s+/, "")
    .replace(/^\s*\d+\.\s+/, "")
    .replace(/^#{1,6}\s+/, "")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[*`]+/g, "")
    .replace(/\s+/g, " ")
    // Removing an inline element mid-sentence ("resolved through <Citation/>,
    // so…") strands the space in front of the punctuation that followed it.
    .replace(/\s+([,.;:!?)\]])/g, "$1")
    .replace(/([([])\s+/g, "$1")
    .trim();
}

function block(heading: string | null, text: string): ProseBlock {
  return { heading, text, fold: foldCase(text) };
}

/**
 * Split a Page body into prose blocks, tracking the current H2.
 *
 * Paragraphs are the unit, with two exceptions that would otherwise produce
 * unusable results: fenced code is dropped entirely, and each **table row**
 * becomes its own block. A Markdown table has no blank lines in it, so it would
 * otherwise collapse into one multi-kilobyte block — carrying its pipes and
 * `| --- |` separator into the passage, and flattening both the proximity and
 * block-length signals across every row at once.
 */
export function proseBlocks(body: string): ProseBlock[] {
  const blocks: ProseBlock[] = [];
  let heading: string | null = null;
  let buffer: string[] = [];

  const flush = (): void => {
    if (buffer.length === 0) return;
    const text = buffer.join(" ").replace(/\s+/g, " ").trim();
    buffer = [];
    if (text) blocks.push(block(heading, text));
  };

  for (const line of stripMarkupOutsideCode(withoutFencedCode(body)).split(
    /\r?\n/,
  )) {
    if (line.trim() === "") {
      flush();
      continue;
    }
    if (/^##\s+/.test(line)) {
      flush();
      const match = /^##\s+(.+?)\s*$/.exec(line);
      if (match) heading = normalizeProse(match[1]) || match[1];
      continue;
    }
    const cells = tableCells(line);
    if (cells) {
      flush();
      if (isSeparatorRow(cells)) continue;
      const row = cells.map(normalizeProse).filter(Boolean).join(" — ");
      if (row) blocks.push(block(heading, row));
      continue;
    }
    const prose = normalizeProse(line);
    if (prose) buffer.push(prose);
  }
  flush();
  return blocks;
}

/** Consecutive prose blocks under one H2: one Page section. */
export type ProseSection = {
  heading: string | null;
  blocks: ProseBlock[];
};

/**
 * Group {@link proseBlocks} output into Page sections, in order. The
 * EvidencePack quotes a section whole (ADR-0067) and Ask's quote check reads
 * the same grouping, so the two cannot disagree about where a section ends.
 */
export function proseSections(blocks: readonly ProseBlock[]): ProseSection[] {
  const sections: ProseSection[] = [];
  for (const block of blocks) {
    const last = sections[sections.length - 1];
    if (last && last.heading === block.heading) last.blocks.push(block);
    else sections.push({ heading: block.heading, blocks: [block] });
  }
  return sections;
}

/** Project a loaded Page down to its searchable prose, or null if unparseable. */
export function pageBodyDocument(page: LoadedPage): PageBodyDocument | null {
  // No frontmatter ⇒ no body either; skipped, the same as the sidebar does.
  if (!page.frontmatter) return null;
  return {
    id: page.id,
    slug: page.slug,
    title: page.frontmatter.title,
    blocks: proseBlocks(page.body ?? ""),
  };
}

/** Query tokens: case-folded, whitespace-split, bounded. */
export function bodyQueryTokens(query: string): string[] {
  return foldCase(query.slice(0, MAX_BODY_QUERY_CHARS))
    .split(/\s+/)
    .filter(Boolean);
}

type Occurrence = {
  start: number;
  end: number;
  token: number;
  /** True when the match begins a word rather than sitting inside one. */
  boundary: boolean;
};

/** Underscore counts as a break, so "sha" starts a word in `generated_at_sha`. */
function startsWord(haystack: string, at: number): boolean {
  return at === 0 || !/[a-z0-9]/.test(haystack[at - 1]);
}

/**
 * Every bounded occurrence of every token, ordered by position — or null when
 * the block misses. With `requireAll` (the AND rule the palette's own matcher
 * applies) one absent token is a miss; without it only a block containing no
 * token at all misses, which is the relaxed fallback's rule.
 *
 * Mid-word matches count, exactly as they do there: typing "refere" has to keep
 * finding "reference" while the reader is still typing. They are merely worth
 * less, which {@link searchPageBodies} ranks on.
 */
function occurrences(
  haystack: string,
  tokens: readonly string[],
  requireAll: boolean,
): Occurrence[] | null {
  const found: Occurrence[] = [];
  for (let token = 0; token < tokens.length; token++) {
    const needle = tokens[token];
    let from = 0;
    let hits = 0;
    while (hits < MAX_OCCURRENCES_PER_TOKEN) {
      const at = haystack.indexOf(needle, from);
      if (at === -1) break;
      found.push({
        start: at,
        end: at + needle.length,
        token,
        boundary: startsWord(haystack, at),
      });
      hits++;
      from = at + 1;
    }
    if (hits === 0 && requireAll) return null;
  }
  if (found.length === 0) return null;
  found.sort((a, b) => a.start - b.start || a.end - b.end);
  return found;
}

/** Indices of the distinct tokens that occur at all. */
function matchedTokens(found: readonly Occurrence[]): Set<number> {
  const matched = new Set<number>();
  for (const occurrence of found) matched.add(occurrence.token);
  return matched;
}

/**
 * Rarity weight per token — what every count in the ranking is scaled by. A
 * whole-question query is mostly glue ("how", "does", "is") plus a few words
 * that name the topic; counting tokens would let three glue words outrank one
 * topic word. Weighting each token by how few blocks contain it (inverse
 * document frequency, in BM25's smoothed form) makes a block covering "stale"
 * and "drift" beat one covering "how", "does" and "a", and — on the strict
 * pass, where every hit covers every token — makes a whole-word match or a
 * repeat of the rare word count for more than one of the common word. The
 * smoothing keeps a token present in every block at a small positive weight
 * rather than zero, so a single-token query still ranks on its counts.
 * Computed over the same substring test the matcher uses, so weight and match
 * agree.
 */
function tokenRarity(
  documents: readonly PageBodyDocument[],
  tokens: readonly string[],
): number[] {
  let blocks = 0;
  const frequency = new Array<number>(tokens.length).fill(0);
  for (const document of documents) {
    for (const candidateBlock of document.blocks) {
      blocks++;
      for (let token = 0; token < tokens.length; token++) {
        if (candidateBlock.fold.includes(tokens[token])) frequency[token]++;
      }
    }
  }
  return frequency.map((df) => Math.log(1 + (blocks - df + 0.5) / (df + 0.5)));
}

/**
 * Rarity-weighted count of distinct tokens that appear as whole words rather
 * than inside one — a whole-word hit on the topic word outweighs one on glue.
 */
function boundaryWeight(
  found: readonly Occurrence[],
  rarity: readonly number[],
): number {
  const seen = new Array<boolean>(rarity.length).fill(false);
  let weight = 0;
  for (const occurrence of found) {
    if (!occurrence.boundary || seen[occurrence.token]) continue;
    seen[occurrence.token] = true;
    weight += rarity[occurrence.token];
  }
  return weight;
}

/** Rarity-weighted occurrence count — repeating the topic word counts most. */
function matchWeight(
  found: readonly Occurrence[],
  rarity: readonly number[],
): number {
  let weight = 0;
  for (const occurrence of found) weight += rarity[occurrence.token];
  return weight;
}

type Window = { start: number; end: number; span: number };

/**
 * The tightest run of text covering every matched token — the proximity signal
 * that separates a paragraph discussing both words from one that merely
 * contains them a screen apart. `target` is how many distinct tokens the block
 * matched: all of them on a strict pass, possibly fewer on a relaxed one.
 */
function tightestWindow(
  found: readonly Occurrence[],
  tokenCount: number,
  target: number,
): Window {
  const counts = new Array<number>(tokenCount).fill(0);
  let covered = 0;
  let left = 0;
  let best: Window = {
    start: found[0].start,
    end: found[found.length - 1].end,
    span: Number.POSITIVE_INFINITY,
  };

  for (let right = 0; right < found.length; right++) {
    if (counts[found[right].token]++ === 0) covered++;
    while (covered === target) {
      const span = found[right].end - found[left].start;
      if (span < best.span) {
        best = { start: found[left].start, end: found[right].end, span };
      }
      if (--counts[found[left].token] === 0) covered--;
      left++;
    }
  }

  // Occurrences are ordered by *start*, so a longer token that began earlier
  // can still end past the closing match. Extend the window over those, or it
  // can cut a matched word in half at a small passage budget.
  for (const occurrence of found) {
    if (occurrence.start >= best.start && occurrence.start < best.end) {
      best.end = Math.max(best.end, occurrence.end);
    }
  }
  return best;
}

/** A readable window of `text` centered on the match, elided where it cuts. */
function passageAround(text: string, window: Window, budget: number): string {
  if (text.length <= budget) return text;

  const slack = Math.max(0, budget - (window.end - window.start));
  let start = Math.max(0, window.start - Math.floor(slack / 2));
  const initialEnd = Math.min(text.length, start + budget);
  start = Math.max(0, initialEnd - budget);
  let end = initialEnd;

  // Snap inwards to whole words, but never past the match itself.
  if (start > 0) {
    const space = text.indexOf(" ", start);
    if (space !== -1 && space < window.start) start = space + 1;
  }
  if (end < text.length) {
    const space = text.lastIndexOf(" ", end);
    if (space !== -1 && space > window.end) end = space;
  }

  const head = start > 0 ? "…" : "";
  const tail = end < text.length ? "…" : "";
  return `${head}${text.slice(start, end).trim()}${tail}`;
}

type Scored = {
  hit: BodyHit;
  /**
   * Rarity-weighted coverage of the query — the relaxed pass's primary key.
   * Constant on a strict pass, where every hit covers every token, so there
   * the keys below decide.
   */
  weight: number;
  /** Rarity-weighted distinct whole-word matches — the strict pass's primary key. */
  whole: number;
  span: number;
  /** Rarity-weighted occurrence count. */
  matches: number;
  /** Block length, the density tiebreak — see {@link searchPageBodies}. */
  length: number;
  slug: string;
};

/** Ordering shared by block selection and the final ranking. */
function compareScored(a: Scored, b: Scored): number {
  return (
    b.weight - a.weight ||
    b.whole - a.whole ||
    a.span - b.span ||
    b.matches - a.matches ||
    a.length - b.length ||
    a.slug.localeCompare(b.slug)
  );
}

/** How one ranking pass matches: the strict AND rule, or the relaxed fallback. */
type Pass = { requireAll: boolean; rarity: readonly number[] };

/** The best-scoring block of one document, or null when the document misses. */
function bestBlock(
  document: PageBodyDocument,
  tokens: readonly string[],
  passageChars: number,
  pass: Pass,
): Scored | null {
  let best: Scored | null = null;
  for (const candidateBlock of document.blocks) {
    const found = occurrences(candidateBlock.fold, tokens, pass.requireAll);
    if (!found) continue;
    const matched = matchedTokens(found);
    const window = tightestWindow(found, tokens.length, matched.size);
    let weight = 0;
    for (const token of matched) weight += pass.rarity[token];
    const candidate: Scored = {
      hit: {
        id: document.id,
        slug: document.slug,
        pageTitle: document.title,
        heading: candidateBlock.heading,
        passage: passageAround(candidateBlock.text, window, passageChars),
        missing: tokens.filter((_, token) => !matched.has(token)),
      },
      weight,
      whole: boundaryWeight(found, pass.rarity),
      span: window.span,
      matches: matchWeight(found, pass.rarity),
      length: candidateBlock.text.length,
      slug: document.slug,
    };
    if (!best || compareScored(candidate, best) < 0) best = candidate;
  }
  return best;
}

/** One ranking pass over the corpus: every document's best block, ordered. */
function rankPass(
  documents: readonly PageBodyDocument[],
  tokens: readonly string[],
  passageChars: number,
  pass: Pass,
): Scored[] {
  const scored: Scored[] = [];
  for (const document of documents) {
    const best = bestBlock(document, tokens, passageChars, pass);
    if (best) scored.push(best);
  }
  return scored.sort(compareScored);
}

/**
 * Rank Pages by their best matching passage. Pure over a prepared corpus, so
 * the ranking is fixture-testable without touching disk.
 *
 * Ordering, in order of authority. Every count below is weighted by token
 * rarity ({@link tokenRarity}), so the word that names the topic decides and
 * the glue around it does not:
 *
 *   1. **Whole-word matches.** A token found inside a longer word is a weaker
 *      signal than one found as a word — "ratio" inside "gene*ratio*n" is an
 *      accident, not a topic. Mid-word matches still *match*, because a reader
 *      mid-word ("refere") must keep finding "reference"; they just lose.
 *   2. **Proximity.** A tighter window means the words are used together rather
 *      than merely co-present in a long paragraph.
 *   3. **Occurrence count**, then the **shorter** block, then slug. These two
 *      are what carry a single-token query, where proximity is meaningless —
 *      one token's window is always that token. Count leads: a block using a
 *      term repeatedly is more likely about it. Length breaks the ties count
 *      leaves, which on a real corpus is most of them.
 *
 * With `relax`, a strict miss on a multi-token query falls back to a second
 * pass where a block matching *any* token qualifies. That pass ranks by
 * rarity-weighted coverage first and then by the same keys, and every hit
 * carries the tokens it is `missing`. The fallback never runs when the strict
 * pass found anything: a full match must not be diluted by partial ones, and
 * a single-token query has nothing to relax.
 */
export function searchPageBodies(
  documents: readonly PageBodyDocument[],
  query: string,
  opts: { limit?: number; passageChars?: number; relax?: boolean } = {},
): BodyHit[] {
  const tokens = bodyQueryTokens(query);
  if (tokens.length === 0) return [];
  const passageChars = opts.passageChars ?? DEFAULT_PASSAGE_CHARS;
  const limit = opts.limit ?? DEFAULT_LIMIT;

  const rarity = tokenRarity(documents, tokens);
  let scored = rankPass(documents, tokens, passageChars, {
    requireAll: true,
    rarity,
  });
  if (scored.length === 0 && opts.relax && tokens.length > 1) {
    scored = rankPass(documents, tokens, passageChars, {
      requireAll: false,
      rarity,
    });
  }
  return scored.slice(0, limit).map((entry) => entry.hit);
}

type CorpusCacheEntry = { key: string; documents: PageBodyDocument[] };

const corpusCache = new Map<string, CorpusCacheEntry>();
const corpusInFlight = new Map<string, Promise<PageBodyDocument[]>>();

function touchCache(target: string, value: CorpusCacheEntry): void {
  corpusCache.delete(target);
  corpusCache.set(target, value);
  while (corpusCache.size > CORPUS_CACHE_MAX_TARGETS) {
    const oldest = corpusCache.keys().next().value;
    if (oldest === undefined) break;
    corpusCache.delete(oldest);
  }
}

/** Test/diagnostic hook. */
export function _clearPageBodyCorpusCache(): void {
  corpusCache.clear();
  corpusInFlight.clear();
}

/**
 * The parsed corpus for one wiki dir, rebuilt only when the Pages on disk move.
 * Keyed by the same metadata fingerprint the search index uses, so both derived
 * indexes agree on when a Page changed without either parsing to find out.
 *
 * Parsing is cached because this is a per-keystroke path: re-reading and
 * re-normalizing every Page body for each character typed is the one thing that
 * would make prose search feel worse than not having it.
 */
export async function loadPageBodyCorpus(
  wikiDir: string,
  options?: { loadPages?: typeof loadWikiPages },
): Promise<PageBodyDocument[]> {
  const target = resolve(wikiDir);
  const key = await pageCorpusFingerprint(target);
  const hit = corpusCache.get(target);
  if (hit?.key === key) {
    touchCache(target, hit);
    return hit.documents;
  }

  const inFlightKey = `${target}\0${key}`;
  const pending = corpusInFlight.get(inFlightKey);
  if (pending) return pending;

  const loadPages = options?.loadPages ?? loadWikiPages;
  const run = loadPages(target).then((pages) =>
    pages
      .map(pageBodyDocument)
      .filter((document): document is PageBodyDocument => document !== null),
  );
  corpusInFlight.set(inFlightKey, run);
  run
    .then(
      (documents) => {
        touchCache(target, { key, documents });
      },
      () => {
        // A failed read is not a property of the page bytes; let the next
        // request retry rather than pinning a rejected Promise in the cache.
      },
    )
    .finally(() => {
      if (corpusInFlight.get(inFlightKey) === run) {
        corpusInFlight.delete(inFlightKey);
      }
    });
  return run;
}

/** The I/O wrapper the route calls: load (or reuse) the corpus, then rank it. */
export async function pageBodyHits(
  wikiDir: string,
  query: string,
  opts: { limit?: number; passageChars?: number; relax?: boolean } = {},
): Promise<BodyHit[]> {
  if (bodyQueryTokens(query).length === 0) return [];
  return searchPageBodies(await loadPageBodyCorpus(wikiDir), query, opts);
}
