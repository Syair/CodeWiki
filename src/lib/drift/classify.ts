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

// Type-only, deliberately: this module is imported by the drift dashboard, a
// Client Component, and a value import from `schema` would pull zod into the
// browser bundle for the sake of one lookup table.
import type { Reference, Role } from "@/lib/wiki/page/schema";
import { contentHash } from "@/lib/code/hash";
// From `./symbol`, not `./treesitter`: the classifier is reached from the drift
// dashboard, a Client Component, and importing the loader here pulls the
// `web-tree-sitter` WASM runtime — and its `fs/promises` — into the browser
// bundle, which fails the production build.
import { symbolAmbiguityGuidance, type ResolvedSymbol } from "@/lib/code/symbol";

export type RefStatus = "fresh" | "stale" | "broken" | "unknown";

export type RefDrift = {
  ref: Reference;
  status: RefStatus;
  reason: string;
  /**
   * Set only when the Reference was not compared at all, because this
   * checkout cannot judge it (ADR-0059). Always paired with status `unknown`,
   * so the roll-up treats it like any other Reference Drift could not decide
   * and Broken still outranks it. Named apart from {@link Detail}, which is
   * the probe's structural fact, not an outcome.
   */
  notCompared?: NotCompared;
};

/**
 * Why a Reference was not compared. **Checkout behind** (ADR-0059): its
 * Evidence commit (the Page anchor) or its Location commit
 * (`located_at`) is placed newer than HEAD, so the working tree predates the
 * code the Page describes and any comparison would report the checkout's age
 * as drift. `commit` is the value as the Page stores it.
 */
export type NotCompared = {
  cause: "checkout-behind";
  value: "evidence" | "location";
  commit: string;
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
  /** Placement decided this Reference cannot be compared here; nothing was read. */
  | { file: "not-compared"; notCompared: NotCompared }
  | { file: "unsafe-path" }
  | { file: "missing" }
  | { file: "oversized"; bytes: number; limit: number }
  | {
      file: "ok";
      fileChanged: boolean | null;
      detail: Detail;
      /** `fileChanged` is null because the baseline diff timed out (design P7). */
      baselineTimedOut?: boolean;
    };

/**
 * The reason a hashless Reference reads Unknown when git ran out of time
 * diffing its baseline. Worded apart from "no git baseline" because the remedy
 * differs: retry, or raise the history timeout (`GIT_HISTORY_TIMEOUT_ENV` in
 * lib/git, named literally here so this pure module stays client-safe).
 */
export const BASELINE_TIMED_OUT_REASON =
  "Git timed out diffing this file against the Page's git baseline, and the Reference has " +
  "no captured hash to compare instead. Retry, or raise CODEWIKI_GIT_HISTORY_TIMEOUT_MS.";

function drift(ref: Reference, status: RefStatus, reason: string): RefDrift {
  return { ref, status, reason };
}

/**
 * The one wording of a not-compared Reference, which every surface prints as
 * is. It names no remedy: the Freshness verdict names that, once, from the
 * whole Page's placement (ADR-0059, "The verdict never recommends what the
 * checkout cannot do").
 */
export function notComparedReason(notCompared: NotCompared): string {
  const which = notCompared.value === "evidence" ? "Evidence" : "Location";
  return (
    `Not compared: this Reference's ${which} commit ${notCompared.commit} is newer than ` +
    `this checkout.`
  );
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
  // First, because nothing else was probed: a Checkout-behind Reference is
  // Unknown by placement alone, and its file is never read (ADR-0059).
  if (probe.file === "not-compared") {
    return {
      ref,
      status: "unknown",
      reason: notComparedReason(probe.notCompared),
      notCompared: probe.notCompared,
    };
  }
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
  // Unknown for want of git evidence: worded as a timeout when that is why.
  const noBaseline = (reason: string) =>
    drift(ref, "unknown", probe.baselineTimedOut ? BASELINE_TIMED_OUT_REASON : reason);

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
        : noBaseline("File-level reference with no git baseline to compare against.");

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
        : noBaseline("No captured hash and no git baseline.");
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
          : noBaseline("Language not supported for symbol-level check and no git baseline.");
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
            : noBaseline("Symbol resolves, but there is no captured hash and no git baseline.");
        }
      }
    }
  }
}

/**
 * The canonical severity order of the drift vocabulary (CONTEXT.md
 * "Freshness"): fresh < unknown < stale < broken. `rollUpPageState` takes the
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
 * Whether a **Role** gets the coarse roll-up — the whole of the coarse policy,
 * as one total table (COD-167).
 *
 * It is keyed by Role, not `type`, because Role is the structural axis
 * (ADR-0032) and `type` is the reading lens; a `module` page promoted to an Area
 * root should get the Area's treatment, and a legacy `overview` page still does
 * because {@link roleOf} infers `area` for it.
 *
 * `category` stays fine-grained. The coarse concession exists for a subsystem
 * root that loosely cites many files (ADR-0022 COD-36); a Category is
 * reference-less by construction (ADR-0032), so the choice is vacuous today —
 * and keeping it strict means an unexpected citation on one surfaces rather
 * than hides.
 */
const COARSE_BY_ROLE: Record<Role, boolean> = {
  category: false,
  area: true,
  content: false,
};

/**
 * Roll a Page's per-reference statuses up to its single Drift state — the worst
 * wins, with the page's **Role** deciding how loudly a merely-edited citation
 * counts.
 *
 * For a coarse Role a per-citation `stale` (a cited file was edited) is read as
 * `fresh`: a subsystem root loosely cites many files and would otherwise sit
 * perpetually amber. Structural breakage (`broken` — a cited file or symbol is
 * gone) always counts, at every Role.
 *
 * The Role is required and the policy is derived, never passed: before COD-167
 * this took a `coarse` boolean that four of seven call sites silently omitted,
 * so the reader and the drift dashboard reported different states for the same
 * Area Page. A caller can no longer express that disagreement.
 */
export function rollUpPageState(
  refs: readonly { status: RefStatus }[],
  role: Role,
): RefStatus {
  const coarse = COARSE_BY_ROLE[role];
  return refs.reduce<RefStatus>((worst, r) => {
    const status = coarse && r.status === "stale" ? "fresh" : r.status;
    return REF_STATUS_SEVERITY[status] > REF_STATUS_SEVERITY[worst]
      ? status
      : worst;
  }, "fresh");
}
