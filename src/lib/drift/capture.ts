/**
 * Generation-time half of drift detection (ADR-0002): after a page passes
 * validation and before it is written, resolve every symbol- and lines-kind
 * Reference against the codebase as it exists right now and stamp
 * `body_hash` / `signature_hash` into the frontmatter.
 *
 * Best-effort by design: a Reference that doesn't resolve at capture time is
 * left hashless rather than failing the generation — the agent cited
 * something that doesn't exist, and the view-time check will surface exactly
 * that as Broken. Any unexpected error returns the source unchanged; capture
 * must never lose a validated page.
 */

import { langForPath, defaultSymbolResolver } from "./treesitter";
import { contentHash } from "./hash";
import { splitPage, joinPage } from "./frontmatter";
import { readProjectFile, sliceLines } from "./read-source";
import type { Reference } from "@/lib/wiki/schema";

export async function captureReferenceHashes(
  source: string,
  cwd: string,
): Promise<string> {
  try {
    const page = splitPage(source);
    if (!page) return source;
    const rawRefs = Array.isArray(page.data.references) ? page.data.references : [];
    const rawCaps = Array.isArray(page.data.capabilities) ? page.data.capabilities : [];
    if (rawRefs.length === 0 && rawCaps.length === 0) return source;

    // page.frontmatter.references is the validated twin of rawRefs, index-
    // aligned; we read through it and write hashes into the raw objects so
    // unknown frontmatter keys survive serialization.
    const refs = rawRefs.length > 0 ? page.frontmatter.references : [];

    for (let i = 0; i < refs.length; i++) {
      const ref = refs[i];
      const raw = rawRefs[i] as Record<string, unknown>;
      try {
        if (ref.kind === "file") continue;
        const file = await readProjectFile(cwd, ref.path);
        if (file.kind !== "ok") continue;

        if (ref.kind === "symbol") {
          const lang = langForPath(ref.path);
          if (!lang) continue;
          const resolved = await defaultSymbolResolver(file.text, lang, ref.symbol);
          if (!resolved) continue;
          raw.body_hash = contentHash(resolved.text);
          raw.signature_hash = contentHash(resolved.signature);
        } else {
          const slice = sliceLines(file.text, ref.lines);
          if (slice === null) continue;
          raw.body_hash = contentHash(slice);
        }
      } catch {
        // Leave this reference hashless; the check side reports it honestly.
      }
    }

    // Capabilities (ADR-0025) are symbol-anchored by construction, so they get
    // the same symbol-kind stamping — capability search classifies them off
    // these hashes exactly as the drift check classifies a symbol Reference.
    const caps = rawCaps.length > 0 ? page.frontmatter.capabilities : [];
    for (let i = 0; i < caps.length; i++) {
      const cap = caps[i];
      const raw = rawCaps[i] as Record<string, unknown>;
      try {
        const file = await readProjectFile(cwd, cap.path);
        if (file.kind !== "ok") continue;
        const lang = langForPath(cap.path);
        if (!lang) continue;
        const resolved = await defaultSymbolResolver(file.text, lang, cap.symbol);
        if (!resolved) continue;
        raw.body_hash = contentHash(resolved.text);
        raw.signature_hash = contentHash(resolved.signature);
      } catch {
        // Leave this capability hashless; search reports it as unflagged-unknown.
      }
    }

    return joinPage(page.data, page.body);
  } catch {
    return source;
  }
}

/** Exposed for the check side: a Reference carries hashes only after capture. */
export function hasCapturedHash(ref: Reference): boolean {
  return ref.kind !== "file" && typeof ref.body_hash === "string";
}
