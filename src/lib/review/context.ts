/**
 * What a Review shows beside a candidate, read only from the session's
 * snapshot: source at `before` or `head`, one file's diff, and the Pages that
 * described the code at the pinned wiki version with each Reference's
 * citation status (ADR-0070). A status says the code changed, never that the
 * Page's sentence is wrong.
 */

import { execFile as execFileCb } from "node:child_process";
import { promisify } from "node:util";

import { contentHash } from "@/lib/code/hash";
import { readProjectFile, sliceLines } from "@/lib/code/read-source";
import { defaultSymbolResolver } from "@/lib/code/symbol-index";
import { langForPath } from "@/lib/code/treesitter";
import { openSourceWindow, type OpenSourceWindowResult, type SourceWindowRequest } from "@/lib/source/window";
import { deriveReferences } from "@/lib/wiki/page/citation-references";
import { roleOf, type Reference } from "@/lib/wiki/page/schema";
import { openEvidencePlacement, type EvidencePlacement } from "@/lib/wiki/placement/evidence-placement";
import { describeLag } from "@/lib/wiki/freshness/lag";
import { pageLag } from "@/lib/wiki/freshness/page-freshness";
import { loadWikiPages, type LoadedPage } from "@/lib/wiki/store/wiki-pages";
import { unitKey } from "./discover";
import type { ReviewSession } from "./session";
import type { ReviewCandidate } from "./types";

const execFile = promisify(execFileCb);

/** A file's diff is cut here; the cut is reported, never silent. */
export const MAX_DIFF_CHARS = 200_000;
/** A Page body is served up to here for "show the whole Page". */
export const MAX_PAGE_BODY_CHARS = 40_000;

export type ReviewSide = "before" | "head";

export function reviewSource(session: ReviewSession, side: ReviewSide, request: SourceWindowRequest): Promise<OpenSourceWindowResult> {
  return openSourceWindow(request, { cwd: side === "head" ? session.open.headRoot : session.open.beforeRoot });
}

export type ReviewFileDiff = { path: string; diff: string; truncated: boolean };

/** One changed file's unified diff between the snapshot's two commits. */
export async function reviewFileDiff(session: ReviewSession, path: string): Promise<ReviewFileDiff | null> {
  const change = session.discovery.changes.find((c) => c.path === path);
  if (!change) return null;
  const { snapshot, headRoot } = session.open;
  const paths = change.oldPath ? [change.oldPath, change.path] : [change.path];
  const { stdout } = await execFile("git", ["diff", "-M", "--relative", "--no-color", snapshot.before, snapshot.head, "--", ...paths], {
    cwd: headRoot,
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
  });
  return { path, diff: stdout.slice(0, MAX_DIFF_CHARS), truncated: stdout.length > MAX_DIFF_CHARS };
}

/** The hash a Reference's `body_hash` would capture at one side; null when it cannot be read. */
async function unitHash(root: string, ref: Reference): Promise<string | null> {
  const file = await readProjectFile(root, ref.path);
  if (file.kind !== "ok") return null;
  if (ref.kind === "file") return contentHash(file.text);
  if (ref.kind === "lines") {
    const slice = sliceLines(file.text, ref.lines);
    return slice === null ? null : contentHash(slice);
  }
  const lang = langForPath(ref.path);
  if (!lang) return null;
  const resolved = await defaultSymbolResolver(file.text, lang, ref.symbol).catch(() => null);
  return resolved && !resolved.ambiguous ? contentHash(resolved.text) : null;
}

export type CitationStatus = {
  /** The stored hash no longer matches `before`: the Page may already have been behind. */
  changedBeforeComparison: boolean;
  /** `before` and `head` differ: this change touched the cited code. */
  changedByChange: boolean;
  /** Why either answer could not be given, when it could not. */
  unknown: string | null;
};

export async function citationStatus(session: ReviewSession, ref: Reference): Promise<CitationStatus> {
  const [atBefore, atHead] = await Promise.all([unitHash(session.open.beforeRoot, ref), unitHash(session.open.headRoot, ref)]);
  const stored = ref.body_hash ?? null;
  const reasons: string[] = [];
  if (!stored) reasons.push("the Page stores no hash for this Reference");
  if (atBefore === null) reasons.push("the cited code does not resolve at before");
  if (atHead === null && atBefore !== null) reasons.push("the cited code does not resolve at head");
  return {
    changedBeforeComparison: stored !== null && atBefore !== null && stored !== atBefore,
    changedByChange: atBefore !== null && atBefore !== atHead,
    unknown: reasons.length ? reasons.join("; ") : null,
  };
}

export type WikiReference = { key: string; role: "candidate" | "trigger" | "other"; status: CitationStatus };

export type WikiPageContext = {
  id: string | null;
  slug: string;
  title: string;
  purpose: string | null;
  /** Why the Page is shown: it listed the candidate (Shared Page), or it cites the candidate's file. */
  why: "shared-page" | "cites-file";
  /** Paragraphs whose Citations name the candidate or a trigger, in body order. */
  passages: string[];
  references: WikiReference[];
  body: string;
  bodyTruncated: boolean;
  /**
   * The Page's Lag, a Page-level figure counted on the person's own clone,
   * not on the snapshot, and named with that Trunk basis (ADR-0070). Shown
   * only in expanded detail; it is not any one Reference's status.
   */
  lag: { text: string; basis: string | null };
};

/** The person's clone's placement, opened once per session; null when it cannot be. */
function placementOf(session: ReviewSession): Promise<EvidencePlacement | null> {
  const held = session.memo.get("placement") as Promise<EvidencePlacement | null> | undefined;
  if (held) return held;
  const opened = openEvidencePlacement(session.target).catch(() => null);
  session.memo.set("placement", opened);
  return opened;
}

async function lagOf(session: ReviewSession, page: LoadedPage): Promise<WikiPageContext["lag"]> {
  const placement = await placementOf(session);
  if (!placement || !page.frontmatter) return { text: "Lag unknown: the clone's Trunk basis could not be read", basis: null };
  const lag = await pageLag(placement, page.slug, page.frontmatter);
  return { text: describeLag(lag, { underRemedy: false }), basis: placement.facts.basis?.label ?? null };
}

/** The snapshot wiki's Pages, read once per session. */
export async function snapshotPages(session: ReviewSession): Promise<LoadedPage[]> {
  const cached = session.memo.get("pages") as LoadedPage[] | undefined;
  if (cached) return cached;
  const pages = session.open.wikiDir ? await loadWikiPages(session.open.wikiDir).catch(() => []) : [];
  session.memo.set("pages", pages);
  return pages;
}

function referencesOf(page: LoadedPage): { refs: Reference[]; stored: Map<string, Reference> } {
  const body = deriveReferences(page.body ?? "").references;
  const storedList = page.frontmatter?.references ?? [];
  const keyOf = (r: Reference) => unitKey(r.path, r.kind === "symbol" ? r.symbol : null, r.kind === "lines" ? r.lines : null);
  return { refs: body.length ? body : storedList, stored: new Map(storedList.map((r) => [keyOf(r), r])) };
}

/** Paragraphs of `body` holding a Citation whose path and symbol (if any) name one of `keys`. */
function passagesFor(body: string, keys: ReadonlySet<string>): string[] {
  const out: string[] = [];
  const paragraphs = body.split(/\n\s*\n/);
  paragraphs.forEach((paragraph, i) => {
    const cites = [...paragraph.matchAll(/<Citation\b([\s\S]*?)\/?>/g)].map((m) => {
      const path = /path\s*=\s*["']([^"']+)["']/.exec(m[1])?.[1];
      const symbol = /symbol\s*=\s*["']([^"']+)["']/.exec(m[1])?.[1];
      return path ? (symbol ? `${path}#${symbol}` : path) : null;
    });
    if (!cites.some((k) => k && [...keys].some((key) => key === k || key.startsWith(`${k}#`) || k.startsWith(`${key}#`)))) return;
    // A paragraph of Citations alone says nothing; keep the prose before it.
    const prose = paragraph.replace(/<Citation\b[\s\S]*?\/?>/g, "").trim();
    if (!prose && i > 0 && !out.includes(paragraphs[i - 1])) out.push(paragraphs[i - 1]);
    out.push(paragraph);
  });
  return out;
}

/** The Pages that described a candidate at the snapshot's wiki version. */
export async function candidateWikiContext(session: ReviewSession, candidate: ReviewCandidate): Promise<WikiPageContext[]> {
  const listedBy = new Set(candidate.evidence.flatMap((e) => (e.source === "shared-page" ? [e.page.slug] : [])));
  const keys = new Set([candidate.unit.key, ...candidate.triggers]);
  const out: WikiPageContext[] = [];
  for (const page of await snapshotPages(session)) {
    const fm = page.frontmatter;
    if (!fm || roleOf(fm) !== "content") continue;
    const { refs, stored } = referencesOf(page);
    const citesFile = refs.some((r) => r.path === candidate.unit.path);
    if (!listedBy.has(page.slug) && !citesFile) continue;
    const shown = refs.filter((r) => {
      const key = unitKey(r.path, r.kind === "symbol" ? r.symbol : null, r.kind === "lines" ? r.lines : null);
      return key === candidate.unit.key || candidate.triggers.includes(key) || r.path === candidate.unit.path;
    });
    const references = await Promise.all(
      shown.map(async (r): Promise<WikiReference> => {
        const key = unitKey(r.path, r.kind === "symbol" ? r.symbol : null, r.kind === "lines" ? r.lines : null);
        // Hashes live on the stored References; a body-only Citation has none.
        const status = await citationStatus(session, stored.get(key) ?? r);
        return { key, role: key === candidate.unit.key ? "candidate" : candidate.triggers.includes(key) ? "trigger" : "other", status };
      }),
    );
    const body = page.body ?? "";
    out.push({
      id: page.id,
      slug: page.slug,
      title: fm.title,
      purpose: fm.purpose ?? null,
      why: listedBy.has(page.slug) ? "shared-page" : "cites-file",
      passages: passagesFor(body, keys),
      references,
      body: body.slice(0, MAX_PAGE_BODY_CHARS),
      bodyTruncated: body.length > MAX_PAGE_BODY_CHARS,
      lag: await lagOf(session, page),
    });
  }
  return out.sort((a, b) => Number(b.why === "shared-page") - Number(a.why === "shared-page") || a.slug.localeCompare(b.slug));
}
