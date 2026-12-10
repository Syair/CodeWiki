/**
 * Generation-time half of drift detection: after a page passes
 * validation and before it is written, resolve every symbol- and lines-kind
 * Reference against the codebase as it exists right now and stamp
 * `body_hash` / `signature_hash` into the frontmatter. File References capture
 * a whole-file `body_hash` so explicit Revalidation remains hash-authoritative
 * even when its source snapshot contains uncommitted work.
 *
 * Best-effort by design: a Reference that doesn't resolve or is ambiguous at
 * capture time is left hashless rather than failing generation — the agent
 * cited something missing or underspecified, and the view-time check will
 * surface Broken or Unknown. Any unexpected error returns the source
 * unchanged; capture must never lose a validated page.
 */

import { langForPath } from "@/lib/code/treesitter";
import { defaultSymbolResolver } from "@/lib/code/symbol-index";
import { symbolAmbiguityGuidance } from "@/lib/code/symbol";
import { contentHash } from "@/lib/code/hash";
import { splitPage, joinPage } from "@/lib/wiki/page/frontmatter";
import {
  referenceAnchor,
  referenceUnitKey,
  symbolUnit,
  type ReferenceAnchor,
} from "@/lib/wiki/page/schema";
import { readProjectFile, sliceLines } from "@/lib/code/read-source";

type StrictCaptureResult =
  | { ok: true; source: string }
  | { ok: false; errors: string[] };

/** The raw frontmatter entry a capture stamps its hashes onto. */
type RawEntry = Record<string, unknown>;

/**
 * What one anchor's content hashes to right now, or why it has none. A Page's
 * Reference, a Capability and a piece of Map evidence all read their hash
 * here, so the same anchor over the same bytes is one hash whoever owns the
 * evidence. `ambiguous` is apart from `unresolved` because a Page drops a
 * hash it already holds for an anchor that names two things.
 */
export type AnchorHashes =
  | { kind: "hashed"; bodyHash: string; signatureHash?: string; lineRange?: readonly [number, number] }
  | { kind: "unresolved"; error: string }
  | { kind: "ambiguous"; error: string };

/**
 * How a failure names its anchor. References and Capabilities differ only in
 * these labels: a Reference names an unreadable file by its path alone and a
 * Capability by its anchor, and `noun` words what failed to resolve.
 */
type AnchorLabels = { file: string; anchor: string; noun: string };

export type AnchorCaptureOptions = {
  expectedFingerprint?: string;
  /** The caller used this exact path to look up the expected fingerprint. */
  requireCanonicalPath?: boolean;
};

/** Hash the content `anchor` names under `cwd`, the source root. */
export async function hashAnchor(
  cwd: string,
  anchor: ReferenceAnchor,
  options: AnchorCaptureOptions & { labels?: AnchorLabels } = {},
): Promise<AnchorHashes> {
  const labels = options.labels ?? { file: anchor.path, anchor: referenceUnitKey(anchor), noun: "symbol" };
  const unresolved = (error: string): AnchorHashes => ({ kind: "unresolved", error });
  const file = await readProjectFile(cwd, anchor.path, {
    fingerprint: options.expectedFingerprint !== undefined,
    requireCanonicalPath: options.requireCanonicalPath,
  });
  if (file.kind !== "ok") {
    return unresolved(
      `${labels.file}: ${
        file.kind === "missing"
          ? "file does not exist"
          : file.kind === "oversized"
            ? `file exceeds the ${file.limit}-byte budget (observed at least ${file.bytes} bytes)`
            : "unsafe path"
      }.`,
    );
  }
  if (options.expectedFingerprint !== undefined && file.fingerprint !== options.expectedFingerprint) {
    return unresolved(`${labels.file}: file changed since collection.`);
  }
  if (anchor.kind === "file") return { kind: "hashed", bodyHash: contentHash(file.text) };
  if (anchor.kind === "lines") {
    const slice = sliceLines(file.text, anchor.lines);
    return slice === null
      ? unresolved(`${labels.anchor}: line range does not resolve.`)
      : { kind: "hashed", bodyHash: contentHash(slice), lineRange: anchor.lines };
  }
  const lang = langForPath(anchor.path);
  if (!lang) return unresolved(`${labels.anchor}: language is not supported.`);
  const resolved = await defaultSymbolResolver(file.text, lang, anchor.symbol);
  if (!resolved) return unresolved(`${labels.anchor}: ${labels.noun} does not resolve.`);
  if (resolved.ambiguous) {
    return {
      kind: "ambiguous",
      error:
        `${labels.anchor}: ${labels.noun} is ambiguous — ` +
        `${symbolAmbiguityGuidance(anchor.symbol, resolved.ambiguousContainers)}`,
    };
  }
  return {
    kind: "hashed",
    bodyHash: contentHash(resolved.text),
    signatureHash: contentHash(resolved.signature),
    lineRange: [resolved.startLine, resolved.endLine],
  };
}

/**
 * Stamp one frontmatter entry with its anchor's hashes. Ambiguity *removes*
 * any previously captured hash: an ambiguous anchor has no single content to
 * be fresh against, so keeping a stale hash would let the check compare
 * against code the Reference may not even name.
 */
async function stampHashes(
  raw: RawEntry,
  cwd: string,
  anchor: ReferenceAnchor,
  labels: AnchorLabels,
  errors: string[],
): Promise<void> {
  try {
    const hashes = await hashAnchor(cwd, anchor, { labels });
    if (hashes.kind === "hashed") {
      raw.body_hash = hashes.bodyHash;
      if (hashes.signatureHash !== undefined) raw.signature_hash = hashes.signatureHash;
      return;
    }
    if (hashes.kind === "ambiguous") {
      delete raw.body_hash;
      delete raw.signature_hash;
    }
    errors.push(hashes.error);
  } catch (err) {
    errors.push(`${labels.file}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function capture(
  source: string,
  cwd: string,
  strict: boolean,
): Promise<StrictCaptureResult> {
  const errors: string[] = [];
  const page = splitPage(source);
  if (!page) {
    return strict
      ? { ok: false, errors: ["Page frontmatter is invalid."] }
      : { ok: true, source };
  }
  const rawRefs = Array.isArray(page.data.references) ? page.data.references : [];
  const rawCaps = Array.isArray(page.data.capabilities) ? page.data.capabilities : [];
  if (rawRefs.length === 0 && rawCaps.length === 0) return { ok: true, source };

  const refs = rawRefs.length > 0 ? page.frontmatter.references : [];
  for (let i = 0; i < refs.length; i++) {
    const ref = refs[i];
    await stampHashes(
      rawRefs[i] as RawEntry,
      cwd,
      referenceAnchor(ref),
      { file: ref.path, anchor: referenceUnitKey(ref), noun: "symbol" },
      errors,
    );
  }

  const caps = rawCaps.length > 0 ? page.frontmatter.capabilities : [];
  for (let i = 0; i < caps.length; i++) {
    const cap = caps[i];
    const label = symbolUnit(cap.path, cap.symbol);
    await stampHashes(
      rawCaps[i] as RawEntry,
      cwd,
      { kind: "symbol", path: cap.path, symbol: cap.symbol },
      { file: label, anchor: label, noun: "capability symbol" },
      errors,
    );
  }

  if (strict && errors.length > 0) return { ok: false, errors };
  return { ok: true, source: joinPage(page.data, page.body) };
}

export async function captureReferenceHashes(
  source: string,
  cwd: string,
): Promise<string> {
  try {
    const result = await capture(source, cwd, false);
    return result.ok ? result.source : source;
  } catch {
    return source;
  }
}

/** Strict capture for Page refresh/Revalidation. Unlike generation's
 * best-effort path, every current Reference and Capability must resolve before
 * CodeWiki may assert a new Fresh baseline. */
export async function captureReferenceHashesStrict(
  source: string,
  cwd: string,
): Promise<StrictCaptureResult> {
  try {
    return await capture(source, cwd, true);
  } catch (err) {
    return {
      ok: false,
      errors: [err instanceof Error ? err.message : String(err)],
    };
  }
}

