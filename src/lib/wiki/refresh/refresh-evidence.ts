/**
 * What a refresh is *about*: the exact Page and source revisions it was proposed
 * against, and the bounded evidence the Agent is shown.
 *
 * The write seam's correctness rests on these revisions: it re-derives both
 * under the wiki write lock and refuses to publish if either moved.
 */

import { createHash } from "node:crypto";
import { createSweepResolver, type FileCache, type RefDrift } from "@/lib/drift/check";
import { defaultSymbolResolver, type SymbolResolver } from "@/lib/code/symbol-index";
import { langForPath } from "@/lib/code/treesitter";
import type { SplitPage } from "@/lib/wiki/page/frontmatter";
import {
  createFileCache,
  readProjectFile,
  readProjectFileCached,
  sliceLines,
  type ProjectFile,
} from "@/lib/code/read-source";
import type { EvidencePlacement } from "@/lib/wiki/placement/evidence-placement";
import { referenceUnitKey, type Frontmatter } from "@/lib/wiki/page/schema";

/** The referenced source files as they were read, plus their joint revision. */
type SourceSnapshot = {
  revision: string;
  files: Map<string, string>;
};

/** Everything a refresh proposal is built from, gathered before the Agent runs. */
export type PreparedRefresh = {
  rawSource: string;
  page: SplitPage;
  pageRevision: string;
  source: SourceSnapshot;
  stale: RefDrift[];
  evidence: string;
};

/**
 * Effects shared by every Page preparation in one refresh run.  Both the
 * snapshot and drift check read through the same FileCache, while the resolver
 * keeps one tree-sitter index per cited path.  The context is intentionally
 * created by the caller for each run: source bytes may change between runs and
 * must never be served from an older preparation.
 */
export type RefreshEvidenceContext = {
  files: FileCache;
  resolver: SymbolResolver;
  /** Injectable for operation-count tests; production uses the guarded reader. */
  readProjectFile: typeof readProjectFile;
  /**
   * The run's one **Evidence placement**, opened before the first
   * preparation, so every Page in the batch is judged against the same
   * reading of the clone.
   */
  placement: EvidencePlacement;
};

export function createRefreshEvidenceContext(
  placement: EvidencePlacement,
  reader: typeof readProjectFile = readProjectFile,
): RefreshEvidenceContext {
  return {
    files: createFileCache(),
    resolver: createSweepResolver(),
    readProjectFile: reader,
    placement,
  };
}

function readCached(
  cwd: string,
  path: string,
  files: FileCache | undefined,
  reader: typeof readProjectFile,
): Promise<ProjectFile> {
  if (!files) return reader(cwd, path);
  return readProjectFileCached(cwd, path, files, reader);
}

/**
 * Total evidence characters across all stale references, and the ceiling for any
 * single one. Bounded because the evidence is pasted into a prompt: an unbounded
 * wiki page citing an unbounded file would otherwise decide how large the Agent
 * call is.
 */
const MAX_EVIDENCE_CHARS = 24_000;
const MAX_ONE_EVIDENCE_CHARS = 8_000;

/** Content hash used for both the Page and source revisions. */
export function revision(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

/** Captured at render time. A confirmation must never take a fresh snapshot
 * as evidence of what the person read before clicking. */
export type PageReview = {
  id: string | null;
  page: string;
  source: string;
  /** Bounded hints for explaining conflicts. Only the complete revisions
   * above decide whether this review still applies. */
  detail?: {
    lines: string[];
    files: { path: string; hash: string }[];
    fileCount: number;
  };
};

const lineHashes = (page: string) => page.split("\n", 256).map(line => revision(line).slice(0, 16));

export function pageReviewChange(review: PageReview, current: string): string {
  if (!review.detail) return "";
  const after = lineHashes(current);
  const before = review.detail.lines;
  for (let i = 0; i < Math.max(before.length, after.length); i++) {
    if (before[i] !== after[i]) return ` First change at MDX line ${i + 1}.`;
  }
  return "";
}

export function sourceReviewChange(review: PageReview, current: SourceSnapshot | { errors: string[] }): string {
  if ("errors" in current) return current.errors.length ? ` ${current.errors[0]}` : "";
  const hashes = new Map(review.detail?.files.map(file => [file.path, file.hash]));
  const changed: string[] = [];
  // Only read and display paths belonging to the current Page. Detail from
  // the request never chooses a file to open.
  for (const [path, text] of current.files) {
    if (hashes.has(path) && hashes.get(path) !== revision(text)) changed.push(path);
    if (changed.length === 3) break;
  }
  return changed.length ? ` Check ${changed.join(", ")}.` : "";
}

export async function reviewOf(
  page: string,
  frontmatter: Frontmatter,
  cwd: string,
): Promise<PageReview | null> {
  const snapshot = await sourceSnapshot(frontmatter, cwd);
  return "errors" in snapshot ? null : {
    id: frontmatter.id ?? null,
    page: revision(page),
    source: snapshot.revision,
    detail: {
      lines: lineHashes(page),
      files: [...snapshot.files].slice(0, 32).map(([path, text]) => ({ path, hash: revision(text) })),
      fileCount: snapshot.files.size,
    },
  };
}

/** Every source path a Page depends on — references and capabilities, deduped. */
function referencedPaths(frontmatter: Frontmatter): string[] {
  return [
    ...new Set([
      ...frontmatter.references.map((ref) => ref.path),
      ...frontmatter.capabilities.map((cap) => cap.path),
    ]),
  ].sort();
}

/**
 * Read every referenced file and hash them together into one revision.
 *
 * All-or-nothing: a missing file or one outside the source root fails the whole
 * snapshot, because a refresh proposed against partial evidence is a refresh
 * proposed against the wrong thing. Path *and* length go into the hash alongside
 * the text, so a rename or a move changes the revision.
 */
export async function sourceSnapshot(
  frontmatter: Frontmatter,
  cwd: string,
  context?: Pick<RefreshEvidenceContext, "files" | "readProjectFile">,
): Promise<SourceSnapshot | { errors: string[] }> {
  const files = new Map<string, string>();
  const errors: string[] = [];
  for (const path of referencedPaths(frontmatter)) {
    const file = await readCached(
      cwd,
      path,
      context?.files,
      context?.readProjectFile ?? readProjectFile,
    );
    if (file.kind !== "ok") {
      errors.push(
        `${path}: ${
          file.kind === "missing"
            ? "file does not exist"
            : file.kind === "oversized"
              ? `file exceeds the ${file.limit}-byte budget (observed at least ${file.bytes} bytes)`
              : "path escapes the source root"
        }.`,
      );
      continue;
    }
    files.set(path, file.text);
  }
  if (errors.length > 0) return { errors };
  const serialized = [...files]
    .map(([path, text]) => `${path}\0${text.length}\0${text}`)
    .join("\0");
  return { revision: revision(serialized), files };
}

function truncate(value: string, max: number): string {
  return value.length <= max
    ? value
    : `${value.slice(0, max)}\n…[evidence truncated]`;
}

/**
 * The current code behind each stale reference, narrowed to what the reference
 * actually cites — the resolved symbol, the cited line range, or the whole file —
 * so the Agent sees the changed code rather than a haystack. Stops once the
 * budget is spent; the references are already ordered by the drift check.
 */
export async function evidenceFor(
  stale: RefDrift[],
  snapshot: SourceSnapshot,
  resolver: SymbolResolver = defaultSymbolResolver,
): Promise<string> {
  const blocks: string[] = [];
  let remaining = MAX_EVIDENCE_CHARS;
  for (const item of stale) {
    if (remaining <= 0) break;
    const ref = item.ref;
    const text = snapshot.files.get(ref.path);
    if (text === undefined) continue;
    let current = text;
    if (ref.kind === "lines") {
      current = sliceLines(text, ref.lines) ?? text;
    } else if (ref.kind === "symbol") {
      const lang = langForPath(ref.path);
      const resolved = lang
        ? await resolver(text, lang, ref.symbol, ref.path).catch(() => null)
        : null;
      current = resolved?.text ?? text;
    }
    const label = referenceUnitKey(ref);
    const block = [
      `### ${label}`,
      `Drift verdict: ${item.status} — ${item.reason}`,
      "```",
      truncate(current, Math.min(MAX_ONE_EVIDENCE_CHARS, remaining)),
      "```",
    ].join("\n");
    blocks.push(block);
    remaining -= block.length;
  }
  return blocks.join("\n\n");
}
