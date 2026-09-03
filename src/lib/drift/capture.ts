/**
 * Generation-time half of drift detection (ADR-0002): after a page passes
 * validation and before it is written, resolve every symbol- and lines-kind
 * Reference against the codebase as it exists right now and stamp
 * `body_hash` / `signature_hash` into the frontmatter. File References capture
 * a whole-file `body_hash` so explicit Revalidation remains hash-authoritative
 * even when its source snapshot contains uncommitted work (ADR-0039).
 *
 * Best-effort by design: a Reference that doesn't resolve or is ambiguous at
 * capture time is left hashless rather than failing generation — the agent
 * cited something missing or underspecified, and the view-time check will
 * surface Broken or Unknown. Any unexpected error returns the source
 * unchanged; capture must never lose a validated page.
 */

import { langForPath } from "./treesitter";
import { defaultSymbolResolver } from "./symbol-index";
import { symbolAmbiguityGuidance } from "./symbol";
import { contentHash } from "./hash";
import { splitPage, joinPage } from "./frontmatter";
import { readProjectFile, sliceLines } from "./read-source";

export type StrictCaptureResult =
  | { ok: true; source: string }
  | { ok: false; errors: string[] };

/** The raw frontmatter entry a capture stamps its hashes onto. */
type RawEntry = Record<string, unknown>;

/**
 * Read one cited file for a capture, or describe why it cannot be hashed.
 * References and Capabilities differ only in how they label the entry, so the
 * label is the parameter and everything else — the reason wording, the
 * best-effort/strict contract, the `continue`-on-failure shape — is shared.
 */
async function captureSource(
  cwd: string,
  path: string,
  label: string,
  errors: string[],
): Promise<string | null> {
  const file = await readProjectFile(cwd, path);
  if (file.kind === "ok") return file.text;
  errors.push(
    `${label}: ${
      file.kind === "missing"
        ? "file does not exist"
        : file.kind === "oversized"
          ? `file exceeds the ${file.limit}-byte budget (observed at least ${file.bytes} bytes)`
          : "unsafe path"
    }.`,
  );
  return null;
}

/**
 * Resolve one cited symbol and stamp its body/signature hashes. Ambiguity
 * *removes* any previously captured hash: an ambiguous anchor has no single
 * content to be fresh against, so keeping a stale hash would let the check
 * compare against code the Reference may not even name. `noun` distinguishes
 * the two callers' wording without duplicating the rule.
 */
async function captureSymbolHashes(
  raw: RawEntry,
  text: string,
  path: string,
  symbol: string,
  label: string,
  noun: string,
  errors: string[],
): Promise<void> {
  const lang = langForPath(path);
  if (!lang) {
    errors.push(`${label}: language is not supported.`);
    return;
  }
  const resolved = await defaultSymbolResolver(text, lang, symbol);
  if (!resolved) {
    errors.push(`${label}: ${noun} does not resolve.`);
    return;
  }
  if (resolved.ambiguous) {
    delete raw.body_hash;
    delete raw.signature_hash;
    errors.push(
      `${label}: ${noun} is ambiguous — ` +
        `${symbolAmbiguityGuidance(symbol, resolved.ambiguousContainers)}`,
    );
    return;
  }
  raw.body_hash = contentHash(resolved.text);
  raw.signature_hash = contentHash(resolved.signature);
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
    const raw = rawRefs[i] as RawEntry;
    // A Reference labels its failures by path alone for a whole-file Reference
    // and by anchor otherwise; a Capability is always symbol-anchored.
    const label =
      ref.kind === "symbol"
        ? `${ref.path}#${ref.symbol}`
        : ref.kind === "lines"
          ? `${ref.path}#L${ref.lines[0]}-${ref.lines[1]}`
          : ref.path;
    try {
      const text = await captureSource(cwd, ref.path, ref.path, errors);
      if (text === null) continue;
      if (ref.kind === "file") {
        raw.body_hash = contentHash(text);
      } else if (ref.kind === "symbol") {
        await captureSymbolHashes(raw, text, ref.path, ref.symbol, label, "symbol", errors);
      } else {
        const slice = sliceLines(text, ref.lines);
        if (slice === null) {
          errors.push(`${label}: line range does not resolve.`);
          continue;
        }
        raw.body_hash = contentHash(slice);
      }
    } catch (err) {
      errors.push(
        `${ref.path}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  const caps = rawCaps.length > 0 ? page.frontmatter.capabilities : [];
  for (let i = 0; i < caps.length; i++) {
    const cap = caps[i];
    const raw = rawCaps[i] as RawEntry;
    const label = `${cap.path}#${cap.symbol}`;
    try {
      const text = await captureSource(cwd, cap.path, label, errors);
      if (text === null) continue;
      await captureSymbolHashes(
        raw,
        text,
        cap.path,
        cap.symbol,
        label,
        "capability symbol",
        errors,
      );
    } catch (err) {
      errors.push(`${label}: ${err instanceof Error ? err.message : String(err)}`);
    }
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

