/**
 * The **Drift** rule (ADR-0002), as one pure total function.
 *
 * Drift classification used to live inside a 127-line orchestrator in
 * `check.ts` that mixed git, file I/O, and tree-sitter — so testing one
 * classification case meant spinning up a git repo, files, and a real parser.
 * COD-45 lifts the rule out: `check.ts` performs the effects and hands a fully
 * resolved {@link Probe} to {@link classifyReference}, which decides the status
 * with no I/O. The classifier owns *every* status — all four broken cases
 * included — which is the locality win; the orchestrator is left as I/O wiring.
 *
 * Pure, total, synchronous: same `(ref, probe)` in ⇒ same `RefDrift` out.
 */

import type { Reference } from "@/lib/wiki/schema";
import { contentHash } from "./hash";
// From `./symbol`, not `./treesitter`: the classifier is reached from the drift
// dashboard, a Client Component, and importing the loader here pulls the
// `web-tree-sitter` WASM runtime — and its `fs/promises` — into the browser
// bundle, which fails the production build.
import { symbolAmbiguityGuidance, type ResolvedSymbol } from "./symbol";

export type RefStatus = "fresh" | "stale" | "broken" | "unknown";

export type RefDrift = {
  ref: Reference;
  status: RefStatus;
  reason: string;
};

/**
 * Outcome of (maybe) running the {@link SymbolResolver} for a symbol reference.
 * Tagged so the classifier can map each to its own status — `resolved`/`gone`/
 * `failed` map to three different statuses the previous `resolved | null` shape
 * couldn't tell apart. `skipped` records the orchestrator's one optimization:
 * an unchanged file never invokes the resolver.
 */
export type SymbolResolution =
  | { status: "skipped" }
  | { status: "resolved"; resolved: ResolvedSymbol }
  /** The cited name matched several declarations in the file — see
   *  `selectDeclaration`. We can't know which one was hashed, so we say so. */
  | { status: "ambiguous"; containers?: string[] }
  | { status: "gone" }
  /** Resolver infrastructure failed (as opposed to a deterministic gone/ambiguous result). */
  | { status: "failed"; infrastructure?: boolean; reason?: string };

/** The per-kind structural facts the orchestrator probed for an existing file. */
export type Detail =
  | { kind: "file"; text?: string }
  | { kind: "lines"; slice: string | null } // null = range out of bounds
  | { kind: "symbol"; langSupported: false }
  | { kind: "symbol"; langSupported: true; resolution: SymbolResolution };

/** Everything the rule needs about a reference's current state — no I/O left. */
export type Probe =
  | { file: "unsafe-path" }
  | { file: "missing" }
  | { file: "oversized"; bytes: number; limit: number }
  | { file: "ok"; fileChanged: boolean | null; detail: Detail };

function drift(ref: Reference, status: RefStatus, reason: string): RefDrift {
  return { ref, status, reason };
}

/**
 * Decide one reference's drift status from its probe. Pure and total.
 *
 * Order matters, and the order is: captured hashes decide, git only fills in
 * for a reference that has none. The git shortcut used to run first and answer
 * `fresh` on `fileChanged === false` outright — but `git diff` cannot see an
 * untracked or ignored path, so it reports every such file as unchanged
 * forever and the shortcut turned a rewritten file into a green badge with the
 * captured hash never consulted. It now only short-circuits a reference with
 * no hash, which is the one case where git genuinely is the best evidence we
 * have (ADR-0002: git is an optimization, never the source of truth).
 */
export function classifyReference(ref: Reference, probe: Probe): RefDrift {
  if (probe.file === "unsafe-path") {
    return drift(ref, "broken", "Path escapes the project root.");
  }
  if (probe.file === "missing") {
    return drift(ref, "broken", "File no longer exists.");
  }
  if (probe.file === "oversized") {
    return drift(
      ref,
      "unknown",
      `Cited file exceeds the ${probe.limit}-byte budget (observed at least ${probe.bytes} bytes).`,
    );
  }

  const { fileChanged, detail } = probe;

  // Git optimization (ADR-0002), for hash-less references only: an untouched
  // file can't have drifted, and nothing else could have answered this one.
  if (fileChanged === false && !ref.body_hash) {
    return drift(ref, "fresh", "File unchanged since generation.");
  }

  switch (ref.kind) {
    case "file":
      if (ref.body_hash && detail.kind === "file" && detail.text !== undefined) {
        return contentHash(detail.text) === ref.body_hash
          ? drift(ref, "fresh", "File matches the captured hash.")
          : drift(ref, "stale", "File changed since its captured hash.");
      }
      return fileChanged
        ? drift(ref, "stale", "File changed since generation.")
        : drift(
            ref,
            "unknown",
            "File-level reference with no git baseline to compare against.",
          );

    case "lines": {
      const slice = detail.kind === "lines" ? detail.slice : null;
      if (slice === null) {
        return drift(
          ref,
          "broken",
          `Line range ${ref.lines[0]}–${ref.lines[1]} is beyond the end of the file.`,
        );
      }
      if (ref.body_hash) {
        return contentHash(slice) === ref.body_hash
          ? drift(ref, "fresh", "Cited lines match the captured hash.")
          : drift(ref, "stale", "Content in the cited line range changed.");
      }
      return fileChanged
        ? drift(
            ref,
            "stale",
            "File changed since generation; no captured hash for the cited lines.",
          )
        : drift(ref, "unknown", "No captured hash and no git baseline.");
    }

    case "symbol": {
      // detail is the symbol variant whenever ref.kind is "symbol" (the
      // orchestrator builds them together); guard for totality.
      if (detail.kind !== "symbol") {
        return drift(ref, "unknown", "Symbol probe missing.");
      }
      if (!detail.langSupported) {
        return fileChanged
          ? drift(
              ref,
              "stale",
              "File changed since generation (language not supported for symbol-level check).",
            )
          : drift(
              ref,
              "unknown",
              "Language not supported for symbol-level check and no git baseline.",
            );
      }
      switch (detail.resolution.status) {
        case "failed":
          return drift(
            ref,
            "unknown",
            detail.resolution.reason ?? "Symbol resolution failed unexpectedly.",
          );
        case "gone":
          return drift(
            ref,
            "broken",
            `Symbol "${ref.symbol}" no longer resolves in this file.`,
          );
        case "ambiguous":
          return drift(
            ref,
            "unknown",
            `Symbol "${ref.symbol}" matches more than one declaration in this file — ` +
              `${symbolAmbiguityGuidance(ref.symbol, detail.resolution.containers)} ` +
              `Drift cannot compare evidence until the citation is qualified.`,
          );
        // Unreachable: the resolver is skipped only for a hash-less reference
        // in an unchanged file, which returned fresh above. Kept for totality.
        case "skipped":
          return drift(ref, "fresh", "File unchanged since generation.");
        case "resolved": {
          const { resolved } = detail.resolution;
          if (ref.body_hash) {
            if (contentHash(resolved.text) === ref.body_hash) {
              return drift(
                ref,
                "fresh",
                "Symbol resolves and matches the captured hash.",
              );
            }
            const signatureIntact =
              !!ref.signature_hash &&
              contentHash(resolved.signature) === ref.signature_hash;
            return drift(
              ref,
              "stale",
              signatureIntact
                ? "Symbol body changed since generation (signature intact)."
                : "Symbol signature and body changed since generation.",
            );
          }
          return fileChanged
            ? drift(
                ref,
                "stale",
                "File changed since generation; no captured hash for this symbol.",
              )
            : drift(
                ref,
                "unknown",
                "Symbol resolves, but there is no captured hash and no git baseline.",
              );
        }
      }
    }
  }
}

/**
 * The canonical severity order of the drift vocabulary (CONTEXT.md
 * "Freshness"): fresh < unknown < stale < broken. `rollUpState` takes the
 * worst; surfaces that sort loudest-first sort by this descending. The one
 * encoding — don't re-declare a rank table per surface.
 */
export const REF_STATUS_SEVERITY: Record<RefStatus, number> = {
  fresh: 0,
  unknown: 1,
  stale: 2,
  broken: 3,
};

/**
 * Roll a set of per-reference statuses up to a single page state — the worst
 * wins. In **coarse** mode (overview/Area pages, ADR-0022 COD-36) a per-citation
 * `stale` (a cited file was merely edited) is treated as `fresh`: a subsystem
 * overview loosely cites many files and would otherwise sit perpetually amber.
 * Structural breakage (`broken` — a cited file/symbol is gone) still counts.
 */
export function rollUpState(
  refs: readonly { status: RefStatus }[],
  coarse = false,
): RefStatus {
  return refs.reduce<RefStatus>((worst, r) => {
    const status = coarse && r.status === "stale" ? "fresh" : r.status;
    return REF_STATUS_SEVERITY[status] > REF_STATUS_SEVERITY[worst]
      ? status
      : worst;
  }, "fresh");
}
