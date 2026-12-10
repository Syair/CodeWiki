import { lstat } from "node:fs/promises";
import { checkoutToken } from "@/lib/wiki/workspace/checkout-token";
import { OperationError } from "@/lib/outcome";
import { isValidPageId } from "@/lib/wiki/page/id-format";
import { splitPage } from "@/lib/wiki/page/frontmatter";
import { inProject } from "@/lib/wiki/placement/reader-url";
import { pageBodyDocument, type PageBodyDocument } from "@/lib/wiki/search/body-search";
import { PAGE_FILE_EXTENSION, pageFileName, pagePath } from "@/lib/wiki/store/layout";
import { isValidSlug } from "@/lib/wiki/store/read";
import { buildRoutingMap, routingMapPageById, type PageInput, type RoutingMap } from "@/lib/wiki/store/routing-map";
import { assertImpactDirectory, exactFileStamp, ImpactSnapshot, readExact } from "@/lib/wiki/workspace-impact/snapshot";
import type { WorkspaceAskCoverage, WorkspaceAskGap, WorkspaceAskPage } from "./workspace-contract";
import { askPublicText, type AskWiki, type ScopedMember } from "./workspace-scope";

type ParsedPage = {
  input: PageInput;
  document: PageBodyDocument;
  searchable: PageBodyDocument;
  hash: string;
};

export type MemberCorpus = {
  member: ScopedMember & { wiki: AskWiki };
  map: RoutingMap;
  documents: PageBodyDocument[];
  pages: Map<string, ParsedPage>;
};

type Scan = {
  member: MemberCorpus["member"];
  slugs: string[];
  pages: Map<string, ParsedPage>;
  seenIds: Set<string>;
};

function hasWiki(member: ScopedMember): member is MemberCorpus["member"] {
  return !!member.wiki;
}

function gap({ info }: ScopedMember, code: WorkspaceAskGap, truncated = false) {
  if (!info.gaps.includes(code)) info.gaps.push(code);
  info.truncated ||= truncated;
}

function wikiPin(wiki: AskWiki) {
  return { ...wiki.wiki, registeredPath: wiki.target.wikiDir };
}

function listingLimit(entries: number, members: number) {
  // Reserve one lookahead per listing so the global bound includes overflow detection.
  return Math.max(0, Math.floor(entries / Math.max(members, 1)) - 1);
}

async function listWiki(wiki: AskWiki, entries: number, signal: AbortSignal) {
  const pin = wikiPin(wiki);
  try {
    const result = await new ImpactSnapshot(pin.path, { entries, files: 0, bytes: 0 }, signal, pin).list();
    if (result.kind !== "ok") return result;
    const slugs = result.entries
      .filter(({ name }) => name.endsWith(PAGE_FILE_EXTENSION))
      .map(({ name }) => name.slice(0, -PAGE_FILE_EXTENSION.length))
      .filter(isValidSlug)
      .sort();
    return { kind: "ok", slugs } as const;
  } catch {
    signal.throwIfAborted();
    return { kind: "unreadable" } as const;
  }
}

async function list(
  scan: Scan,
  entryLimit: number,
  signal: AbortSignal,
): Promise<void> {
  const result = await listWiki(scan.member.wiki, entryLimit, signal);
  if (result.kind !== "ok") {
    gap(scan.member, result.kind === "limit" ? "directory-limit" : "directory-unreadable", result.kind === "limit");
    scan.member.info.search = "unavailable";
    return;
  }
  scan.slugs = result.slugs;
  scan.member.info.pagesListed = scan.slugs.length;
}

async function readWikiPage(wiki: AskWiki, slug: string, maxBytes: number, signal: AbortSignal) {
  const pin = wikiPin(wiki);
  try {
    return await readExact(pin.path, pageFileName(slug), maxBytes, signal, pin);
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof OperationError) return { kind: "unsafe" } as const;
    throw error;
  }
}

async function readCandidate(
  scan: Scan,
  slug: string,
  maxBytes: number,
  coverage: WorkspaceAskCoverage,
  signal: AbortSignal,
): Promise<number> {
  const { member, pages, seenIds } = scan;
  const file = await readWikiPage(member.wiki, slug, maxBytes, signal);
  if (file.kind !== "ok") {
    if (file.kind === "limit") {
      gap(member, maxBytes < coverage.limits.pageBytes ? "scan-limit" : "page-size-limit", true);
    } else {
      gap(member, "page-read-failure");
    }
    // A failed read may already have consumed its allocation.
    return maxBytes + 1;
  }
  const page = splitPage(file.text);
  if (!page) {
    gap(member, "page-read-failure");
    return file.bytes + 1;
  }
  member.info.pagesRead++;
  const { frontmatter, body } = page;
  const { id, title, type } = frontmatter;
  if (!id || !isValidPageId(id)) {
    gap(member, "page-without-id");
    return file.bytes + 1;
  }
  if (seenIds.has(id)) {
    pages.delete(id);
    gap(member, "ambiguous-page-id");
    return file.bytes + 1;
  }
  seenIds.add(id);
  // The canonical URL's title segment must not disclose a filesystem path.
  if (askPublicText(title, title.length) !== title) {
    gap(member, "page-read-failure");
    return file.bytes + 1;
  }
  const document = pageBodyDocument({ slug, id, source: file.text, frontmatter, body })!;
  // Redact before passage selection so clipping cannot remove the part of an
  // absolute path that identifies it as a path.
  const redacted = askPublicText(body);
  const searchable = redacted === body ? document :
    pageBodyDocument({ slug, id, source: file.text, frontmatter, body: redacted })!;
  pages.set(id, {
    input: { id, slug, title, type, parent: null, provenance: null, referencePaths: [] },
    document,
    searchable,
    hash: file.hash,
  });
  return file.bytes + 1;
}

export async function readMemberCorpora(
  members: ScopedMember[],
  coverage: WorkspaceAskCoverage,
  signal: AbortSignal,
): Promise<MemberCorpus[]> {
  const scans: Scan[] = members.filter(hasWiki).map((member) => ({
    member, slugs: [], pages: new Map(), seenIds: new Set(),
  }));
  const entryLimit = listingLimit(coverage.limits.scanEntries, scans.length);
  for (const scan of scans) await list(scan, entryLimit, signal);

  let bytesLeft = coverage.limits.scanBytes;
  const maxPages = Math.max(0, ...scans.map(({ slugs }) => slugs.length));
  // Round-robin so a large wiki cannot consume all the page reads first.
  for (let index = 0; index < maxPages; index++) {
    for (const scan of scans) {
      signal.throwIfAborted();
      const slug = scan.slugs[index];
      if (slug === undefined) continue;
      if (coverage.filesAttempted === coverage.limits.scanFiles || bytesLeft <= 1) {
        gap(scan.member, "scan-limit", true);
        continue;
      }
      coverage.filesAttempted++;
      // The bounded reader may probe one byte past the original file size.
      const charged = await readCandidate(scan, slug, Math.min(bytesLeft - 1, coverage.limits.pageBytes), coverage, signal);
      bytesLeft -= charged;
      coverage.scanBytesCharged += charged;
    }
  }
  return scans.map(({ member, pages }) => ({
    member, pages,
    map: buildRoutingMap([...pages.values()].map((page) => page.input)),
    documents: [...pages.values()].map((page) => page.searchable),
  }));
}

export function askPage(corpus: MemberCorpus, id: string): WorkspaceAskPage | null {
  const projectId = corpus.member.wiki.projectId;
  const page = corpus.map.pages.find((page) => page.id === id);
  return page ? {
    projectId, pageId: page.id, memberId: corpus.member.info.memberId,
    checkout: checkoutToken(projectId, corpus.member.wiki.source, corpus.member.wiki.wiki), slug: page.slug,
    title: askPublicText(page.title, 240), url: inProject(projectId, page.url),
  } : null;
}

type Verification = {
  corpus: MemberCorpus;
  refs: WorkspaceAskPage[];
  slugs: string[];
  read: Map<string, { hash: string; stamp: string }>;
  inputs: PageInput[];
};

/** The reader's rebuilt map takes the first matching id in slug order. A
 * bounded prefix can prove that winner only when it contains every earlier
 * eligible filename and each of those reads can establish its identity. */
export async function captureCanonicalPageProof(
  byProject: ReadonlyMap<string, MemberCorpus>,
  refs: WorkspaceAskPage[],
  { scanEntries, scanFiles, pageBytes }: WorkspaceAskCoverage["limits"],
  maxReferences: number,
  signal: AbortSignal,
) {
  const grouped = new Map<string, WorkspaceAskPage[]>();
  for (const ref of refs) {
    const group = grouped.get(ref.projectId) ?? [];
    group.push(ref);
    grouped.set(ref.projectId, group);
  }
  const entries = listingLimit(scanEntries, grouped.size);
  const checks: Verification[] = [];
  for (const [projectId, pages] of grouped) {
    const corpus = byProject.get(projectId)!;
    const maxSlug = pages.map(({ slug }) => slug).sort().at(-1)!;
    const listing = await listWiki(corpus.member.wiki, entries, signal);
    checks.push({
      corpus, refs: pages, read: new Map(), inputs: [],
      slugs: listing.kind === "ok" ? listing.slugs.filter((slug) => slug <= maxSlug) : [],
    });
  }

  // Keep the original publication byte allowance of one bounded file per
  // allowed citation. Prefix competitors and lookahead share that allowance.
  let bytesLeft = maxReferences * (pageBytes + 1);
  let filesLeft = scanFiles;
  const maxSlugs = Math.max(0, ...checks.map(({ slugs }) => slugs.length));
  for (let index = 0; index < maxSlugs && filesLeft > 0 && bytesLeft > 1; index++) {
    for (const check of checks) {
      const slug = check.slugs[index];
      if (slug === undefined || check.read.size !== index || filesLeft === 0 || bytesLeft <= 1) continue;
      const limit = Math.min(pageBytes, bytesLeft - 1);
      filesLeft--;
      const file = await readWikiPage(check.corpus.member.wiki, slug, limit, signal);
      bytesLeft -= (file.kind === "ok" ? file.bytes : limit) + 1;
      if (file.kind !== "ok") continue;
      check.read.set(slug, { hash: file.hash, stamp: file.stamp });
      const fm = splitPage(file.text)?.frontmatter;
      if (fm?.id) check.inputs.push({
        id: fm.id, slug, title: fm.title, type: fm.type,
        parent: null, provenance: null, referencePaths: [],
      });
    }
  }

  const proofs: { member: MemberCorpus["member"]; read: Verification["read"]; refs: WorkspaceAskPage[] }[] = [];
  let changed = false;
  for (const check of checks) {
    const { corpus, read } = check;
    const map = buildRoutingMap(check.inputs);
    const candidates: WorkspaceAskPage[] = [];
    for (const ref of check.refs) {
      const file = read.get(ref.slug);
      if (file && file.hash !== corpus.pages.get(ref.pageId)?.hash) {
        gap(corpus.member, "changed");
        changed = true;
      } else if (file && routingMapPageById(map, ref.pageId)?.slug === ref.slug) {
        candidates.push(ref);
      } else {
        gap(corpus.member, "canonical-page-unverified");
      }
    }
    if (candidates.length > 0) proofs.push({ member: corpus.member, read, refs: candidates });
  }
  return {
    changed,
    async revalidate() {
      // The checkout and membership recheck can take time. Verify the
      // captured filename prefix and stamps immediately before publication.
      const accepted = new Set<WorkspaceAskPage>();
      for (const { member, read, refs } of proofs) {
        const stable = await unchangedPrefix(member.wiki, read, entries, signal);
        for (const ref of refs) {
          if (stable.has(ref.slug)) accepted.add(ref);
          else gap(member, "canonical-page-unverified");
        }
      }
      return accepted;
    },
  };
}

async function unchangedPrefix(
  wiki: AskWiki, read: Verification["read"], entries: number, signal: AbortSignal,
): Promise<Set<string>> {
  const stable = new Set<string>();
  const latest = await listWiki(wiki, entries, signal);
  if (latest.kind !== "ok") return stable;
  const pin = wikiPin(wiki);
  for (const [slug, { stamp }] of read) {
    signal.throwIfAborted();
    if (latest.slugs[stable.size] !== slug) break;
    const stat = await lstat(pagePath(pin.path, slug), { bigint: true }).catch(() => null);
    if (!stat?.isFile() || exactFileStamp(stat) !== stamp) break;
    stable.add(slug);
  }
  try {
    await assertImpactDirectory(pin, signal);
  } catch {
    signal.throwIfAborted();
    stable.clear();
  }
  return stable;
}
