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

import {
  langForPath,
  defaultSymbolResolver,
  symbolAmbiguityGuidance,
} from "./treesitter";
import { contentHash } from "./hash";
import { splitPage, joinPage } from "./frontmatter";
import { readProjectFile, sliceLines } from "./read-source";
import type { Reference } from "@/lib/wiki/schema";

export type StrictCaptureResult =
  | { ok: true; source: string }
  | { ok: false; errors: string[] };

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
    const raw = rawRefs[i] as Record<string, unknown>;
    try {
      const file = await readProjectFile(cwd, ref.path);
      if (file.kind !== "ok") {
        errors.push(
          `${ref.path}: ${
            file.kind === "missing"
              ? "file does not exist"
              : file.kind === "oversized"
                ? `file exceeds the ${file.limit}-byte budget (observed at least ${file.bytes} bytes)`
                : "unsafe path"
          }.`,
        );
        continue;
      }
      if (ref.kind === "file") {
        raw.body_hash = contentHash(file.text);
      } else if (ref.kind === "symbol") {
        const lang = langForPath(ref.path);
        if (!lang) {
          errors.push(`${ref.path}#${ref.symbol}: language is not supported.`);
          continue;
        }
        const resolved = await defaultSymbolResolver(file.text, lang, ref.symbol);
        if (!resolved) {
          errors.push(`${ref.path}#${ref.symbol}: symbol does not resolve.`);
          continue;
        }
        if (resolved.ambiguous) {
          delete raw.body_hash;
          delete raw.signature_hash;
          errors.push(
            `${ref.path}#${ref.symbol}: symbol is ambiguous — ` +
              `${symbolAmbiguityGuidance(ref.symbol, resolved.ambiguousContainers)}`,
          );
          continue;
        }
        raw.body_hash = contentHash(resolved.text);
        raw.signature_hash = contentHash(resolved.signature);
      } else {
        const slice = sliceLines(file.text, ref.lines);
        if (slice === null) {
          errors.push(
            `${ref.path}#L${ref.lines[0]}-${ref.lines[1]}: line range does not resolve.`,
          );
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
    const raw = rawCaps[i] as Record<string, unknown>;
    try {
      const file = await readProjectFile(cwd, cap.path);
      if (file.kind !== "ok") {
        errors.push(
          `${cap.path}#${cap.symbol}: ${
            file.kind === "missing"
              ? "file does not exist"
              : file.kind === "oversized"
                ? `file exceeds the ${file.limit}-byte budget (observed at least ${file.bytes} bytes)`
                : "unsafe path"
          }.`,
        );
        continue;
      }
      const lang = langForPath(cap.path);
      if (!lang) {
        errors.push(`${cap.path}#${cap.symbol}: language is not supported.`);
        continue;
      }
      const resolved = await defaultSymbolResolver(file.text, lang, cap.symbol);
      if (!resolved) {
        errors.push(`${cap.path}#${cap.symbol}: capability symbol does not resolve.`);
        continue;
      }
      if (resolved.ambiguous) {
        delete raw.body_hash;
        delete raw.signature_hash;
        errors.push(
          `${cap.path}#${cap.symbol}: capability symbol is ambiguous — ` +
            `${symbolAmbiguityGuidance(cap.symbol, resolved.ambiguousContainers)}`,
        );
        continue;
      }
      raw.body_hash = contentHash(resolved.text);
      raw.signature_hash = contentHash(resolved.signature);
    } catch (err) {
      errors.push(
        `${cap.path}#${cap.symbol}: ${err instanceof Error ? err.message : String(err)}`,
      );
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

/** Exposed for the check side: a Reference carries hashes only after capture. */
export function hasCapturedHash(ref: Reference): boolean {
  return typeof ref.body_hash === "string";
}
