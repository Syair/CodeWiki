/**
 * Applying an accepted repair — the write half of ADR-0028's Broken exit.
 *
 * Proposing lives in `drift/repair.ts` and is strictly read-only: it searches
 * the tree for where cited code went. Accepting one *writes a Page*, so it
 * belongs on this side of the boundary, behind **Publication** (ADR-0047) like
 * every other Page write. Keeping it here is also what stops `drift/` from
 * importing the publication module and re-forming the barrel → repair →
 * publication import cycle.
 */

import { toPosixPath } from "@/lib/util/path";
import { ReferenceSchema, type Reference } from "@/lib/wiki/schema";
import type { WikiTarget } from "@/lib/wiki/target";
import { joinPage, splitPage } from "@/lib/drift/frontmatter";
import { readPage } from "./read";
import { withExpandLock } from "./expand-lock";
import { prepare, publish } from "./publication";

/** Anchor-identity comparison — hashes deliberately excluded. */
function sameAnchor(a: Reference, b: Reference): boolean {
  if (a.kind !== b.kind || toPosixPath(a.path) !== toPosixPath(b.path)) return false;
  if (a.kind === "symbol" && b.kind === "symbol") return a.symbol === b.symbol;
  if (a.kind === "lines" && b.kind === "lines") {
    return a.lines[0] === b.lines[0] && a.lines[1] === b.lines[1];
  }
  return true;
}

/** Drop all proposal/wire evidence before resolving the replacement. */
function anchorOnly(ref: Reference): Reference {
  switch (ref.kind) {
    case "symbol":
      return { kind: "symbol", path: ref.path, symbol: ref.symbol };
    case "lines":
      return { kind: "lines", path: ref.path, lines: ref.lines };
    case "file":
      return { kind: "file", path: ref.path };
  }
}

/** Carry only evidence already persisted on the matched original anchor. */
function carryPersistedEvidence(anchor: Reference, persisted: Reference): Reference {
  if (anchor.kind !== persisted.kind) return anchor;
  if (anchor.kind === "symbol" && persisted.kind === "symbol") {
    return {
      ...anchor,
      ...(persisted.body_hash !== undefined ? { body_hash: persisted.body_hash } : {}),
      ...(persisted.signature_hash !== undefined
        ? { signature_hash: persisted.signature_hash }
        : {}),
    };
  }
  if (persisted.body_hash !== undefined) {
    return { ...anchor, body_hash: persisted.body_hash };
  }
  return anchor;
}

export type ApplyRepairResult =
  | { kind: "ok" }
  | { kind: "busy"; message: string }
  | { kind: "not-found"; message: string }
  | { kind: "mismatch"; message: string }
  | { kind: "invalid"; message: string };

/**
 * Replace one Reference's anchor in a page's frontmatter and rewrite the page
 * atomically. `original` must still match what's on disk at `refIndex` — the
 * page may have been regenerated since the proposal was made.
 *
 * Mutates the raw frontmatter object (not the validated twin) so keys outside
 * the schema survive, mirroring how capture writes hashes.
 *
 * Unlike ordinary page writes, a repair may be safely retried by its human
 * caller. It therefore uses the strict lock rather than `withWikiWrite`'s
 * busy-lock fallback: proceeding unlocked would put the proposal check before
 * a concurrent write and permit this stale repair to overwrite it.
 */
export async function applyRepair(
  slug: string,
  refIndex: number,
  original: Reference,
  replacement: Reference,
  target: WikiTarget,
  opts?: { lockWaitMs?: number },
): Promise<ApplyRepairResult> {
  const { cwd, wikiDir } = target;
  const parsed = ReferenceSchema.safeParse(replacement);
  if (!parsed.success) {
    return { kind: "invalid", message: "Replacement is not a valid Reference." };
  }

  const locked = await withExpandLock<ApplyRepairResult>(
    wikiDir,
    async () => {
      // The page must be captured only after the lock is held. A proposal may
      // have waited behind refresh/generation, so any pre-lock read is stale by
      // definition and cannot safely authorize an overwrite.
      const raw = await readPage(slug, wikiDir);
      const page = raw ? splitPage(raw.source) : null;
      if (!raw || !page) {
        return {
          kind: "not-found",
          message: `Page "${slug}" not found or unparseable.`,
        };
      }

      const refs = page.frontmatter.references;
      if (refIndex < 0 || refIndex >= refs.length) {
        return { kind: "mismatch", message: "Reference index is out of range." };
      }
      if (!sameAnchor(refs[refIndex], original)) {
        return {
          kind: "mismatch",
          message: "The page changed since this repair was proposed — re-check drift.",
        };
      }

      const rawRefs = page.data.references as Record<string, unknown>[];
      const anchor = rawRefs[refIndex];
      for (const key of [
        "kind",
        "path",
        "symbol",
        "lines",
        "body_hash",
        "signature_hash",
      ]) {
        delete anchor[key];
      }
      const trustedReplacement = carryPersistedEvidence(
        anchorOnly(parsed.data),
        refs[refIndex],
      );
      Object.assign(anchor, trustedReplacement);

      // Publication carries the attested evidence through untouched: this
      // re-anchors one Reference, so it captures nothing, advances no
      // Freshness anchor, and asserts no new attestation (ADR-0047). Its
      // policy also owns the awaited map rebuild — a repair changes the
      // materialized byFile/bySymbol indexes, so `ok` must mean both the Page
      // and its routing contract were published under this same lock.
      const accepted = await prepare({
        intent: { kind: "repair-anchor" },
        source: joinPage(page.data, page.body),
        // Read above, under this lock, so publish()'s revision check holds.
        prior: raw.source,
        cwd,
        wikiDir,
        slug,
        // Every caller today is the web app's repair dialog, a person's
        // choice among ranked proposals (ADR-0059). A real authority is
        // threaded when repair-anchor becomes trunk-checked in a wiki
        // repository (P5.2's Location commits).
        authority: "human",
      });
      if (!accepted.ok) {
        return { kind: "invalid", message: accepted.errors.join(" ") };
      }
      await publish(accepted.page, { wikiDir, context: "drift repair" });
      return { kind: "ok" };
    },
    { waitMs: opts?.lockWaitMs },
  );

  return locked.ok
    ? locked.value
    : { kind: "busy", message: "The wiki is busy — retry the repair." };
}
