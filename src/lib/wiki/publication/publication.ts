/**
 * **Publication** (CONTEXT.md): the single flow by which any draft or
 * edit becomes an accepted **Page**.
 *
 * The tail every write shares — decide the anchor sha, stamp identity and
 * **Provenance**, capture **Reference** hashes, run the renderability gate,
 * claim a slug, rebuild the **Routing map** — lives here once, so no writer
 * can assemble a different subset of it.
 *
 * The split is between the *invariant* and the *transaction*:
 *
 *   - {@link prepare} owns everything that makes a Page acceptable — anchor,
 *     stamps, capture, the gate and the intent's authoring rules — and returns
 *     a {@link PreparedPage} that no caller can construct. It performs no
 *     writes.
 *   - {@link openWikiTransaction} is the one integrator, and it accepts only
 *     a `PreparedPage`: every Page write and removal lands through it, in the
 *     structural path's proven order (every prior re-read, writes before
 *     deletes, then one Routing map rebuild whose policy the landed intents
 *     decide). {@link publish} is one-Page sugar over it; the batch and
 *     structural commits are thin callers that hand it what they prepared.
 *
 * Policy is derived from a **closed** set of write intents, never passed in.
 * An intent carries per-call *data* (which id, which parent); every decision it
 * implies is looked up in {@link PUBLICATION_POLICY}. A new policy combination
 * is a new named intent — a reviewable act — which is precisely what a caller
 * flag would not be.
 *
 * Where an intent's write runs relative to the wiki lock stays the caller's
 * call: an update that must not read a stale target snapshot prepares *inside*
 * the lock, while generation deliberately prepares outside it so a multi-minute
 * capture does not hold the lock. The integrator locks its own write either
 * way, and the lock is re-entrant.
 */

import { access, link, mkdir, rename, unlink } from "node:fs/promises";
import { constants } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { atomicReplace } from "@/lib/fs/atomic-file";
import { gitCauseText, systemGit, type GitAnswer, type GitPort } from "@/lib/git";
import { captureReferenceHashes, captureReferenceHashesStrict } from "@/lib/drift/capture";
import { bodyAfterFrontmatter, joinPage, splitPageRaw } from "@/lib/wiki/page/frontmatter";
import { createRepositoryPathResolver, type RepositoryPathResolver } from "@/lib/repository-path";
import { belowRoot, CASE_INSENSITIVE_FS, normalizedRoots, toPosixPath } from "@/lib/util/path";
import {
  mayFoldUpdateExisting,
  mayPersistPolicy,
  mayRepairAnchor,
  mayRevalidate,
  requiresCleanCitedPaths,
  type CallerAuthority,
} from "./caller-authority";
import type {
  CheckoutRemedyRefusal,
  MissingEvidenceConfirmation,
} from "@/lib/wiki/placement/checkout-refusal";
import { citedFileErrors, codeWrappedCitationErrors } from "@/lib/wiki/page/citation-references";
import { bindCrossLinkIds, validateCrossLinkTargets } from "@/lib/wiki/store/crosslinks";
import type { DeploymentShape } from "@/lib/wiki/placement/deployment-shape";
import { openEvidencePlacement, type EvidencePlacement } from "@/lib/wiki/placement/evidence-placement";
import { LABEL_SHA_LENGTH } from "@/lib/wiki/placement/placement-summary";
import { withWikiWrite } from "@/lib/wiki/store/write-lock";
import { checkMonotoneCapture, confirmationMisuseMessage } from "./monotone-capture";
import { validatePageCompleteness } from "@/lib/wiki/page/page-completeness";
import { normalizePagePurpose } from "@/lib/wiki/page/page-purpose";
import { validatePageStructure } from "@/lib/wiki/page/page-structure";
import { PageRevisionConflict, type PublicationRefusal } from "./publication-errors";
import { remedyInstruction } from "@/lib/wiki/placement/placement-summary";
import { pagePath } from "@/lib/wiki/store/layout";
import { applyPolicyWrites, wikiDirExists, type PolicyWrites } from "@/lib/wiki/placement/policy";
import { isValidSlug, readPage } from "@/lib/wiki/store/read";
import {
  loadOrBuildRoutingMapReadOnly,
  reportRoutingMapRebuildFailure,
  writeRoutingMap,
  type RoutingMap,
} from "@/lib/wiki/store/routing-map";
import type { Provenance, Role } from "@/lib/wiki/page/schema";
import { readSourceCleanliness, subject, uncleanSource } from "@/lib/wiki/placement/source-cleanliness";
import { validateTitle } from "@/lib/wiki/page/title-rule";
import type { StateChartModel } from "@/lib/wiki/page/state-chart";
import { validateComponents } from "@/lib/wiki/page/validate";
import { ensureWikiDirHygieneBestEffort } from "@/lib/wiki/store/wiki-dir-hygiene";
import { resolveSlug } from "@/lib/wiki/store/write";

/* -------------------------------------------------------------------------- */
/* Intents and their policy                                                    */
/* -------------------------------------------------------------------------- */

/**
 * Every way a Page may enter the wiki. The union is closed on purpose: adding a
 * row to {@link PUBLICATION_POLICY} is how a new flow declares itself, and
 * there is no call-site override that could route around the table.
 */
export type PublicationIntentKind =
  | "generate"
  | "regen-in-place"
  | "reformat"
  | "direct-create"
  | "direct-update"
  | "refresh"
  | "revalidate"
  | "repair-anchor"
  | "link-rebind"
  | "area-jurisdiction"
  | "category-create"
  | "structural-move";

/** How a Reference's evidence is (re)captured for an intent. */
type CapturePolicy = "strict" | "lenient" | "none";

/**
 * What an intent does to the Revalidation attestation. `clear` on a create is a
 * no-op by construction — a new Page carries no attestation — which is why the
 * table needs no fourth "not applicable" state.
 */
type VerifiedPolicy = "clear" | "preserve" | "stamp";

/**
 * Whether a failed **Routing map** rebuild fails the write. `best-effort` is
 * the general policy — Pages are the source of truth and the map is a cache
 * that the next structural write heals. `awaited` belongs to a write whose
 * whole purpose is the materialized index: a repaired anchor that never
 * reached `byFile`/`bySymbol` has not been repaired in any sense the caller
 * asked for.
 */
type RebuildPolicy = "best-effort" | "awaited";

/**
 * The authoring rules a Page is accepted under, beyond the renderability gate:
 * one row per intent, so a new rule is a new column and the flows
 * that skip it say so here rather than by leaving a call out. Every writer that
 * wants the answer before {@link prepare} (a retry prompt, an early refusal)
 * asks {@link checkAcceptance} for it, and `prepare` asks again over the bytes
 * it is about to accept.
 */
export type AcceptanceRules = {
  /** The topic-noun title rule. */
  title: boolean;
  /** No empty section, no Page that ends on a heading. */
  completeness: boolean;
  /** No wall of text: the paragraph and unsectioned-prose limits. */
  structure: boolean;
  /**
   * Every CrossLink resolves in the Routing map, or names this Page or one a
   * caller knows is about to land beside it.
   */
  crossLinks: boolean;
  /** No Citation of a real file hidden in inline code, citing nothing. */
  codeWrappedCitations: boolean;
  /** Newly generated prose must cite existing files in this checkout. */
  citedFiles: boolean;
  /**
   * What a write may do to the Page's State charts. Whatever the value, the
   * State chart gate judges every chart in the bytes before they are written:
   * inside the renderability gate for a gated row, on its own for a row that
   * is not gated. The two values differ over who wrote the body.
   *
   * `authored` is for a body a caller or an Agent produced: it may add a
   * chart or change one, and it keeps every chart the Page on disk holds,
   * by chart id, unless the write names the chart as removed. A Feature can
   * link a chart, so a rewrite never drops one without saying so.
   *
   * `carried` is for a write that carries the body it read, or one CodeWiki
   * rewrote or seeded itself: the bytes hold exactly the charts the Page on
   * disk holds, model for model. It adds none, changes none and drops none,
   * so a created Page holds none. The one exception is a chart a structural
   * change moves in from a Page it dissolves into this one: it may be added,
   * model for model as that Page held it ({@link PrepareInput.carriedStateCharts}).
   */
  stateCharts: "authored" | "carried";
  /**
   * `first` stops at the first rule that fails, for a writer that feeds the
   * errors to one Agent retry and wants it to fix one thing;
   * `accumulate` names every failure, for a caller that fixes all at once.
   */
  errors: "first" | "accumulate";
};

type PublicationPolicy = {
  /**
   * Mints or advances the **Freshness anchor**, and is therefore subject to
   * the Trunk rule. False for intents that only rewrite an existing
   * Page's links or carry evidence already attested elsewhere.
   */
  capturesAnchor: boolean;
  capture: CapturePolicy;
  verified: VerifiedPolicy;
  /** The renderability gate over the exact bytes to be published. */
  gate: boolean;
  /** The authoring rules over and above the gate. */
  accept: AcceptanceRules;
  rebuild: RebuildPolicy;
  /**
   * Stamps a **Location commit** on the one Reference the intent names, but
   * only where prepare derives a Wiki repository: there the
   * stamp is trunk-checked (I2 on HEAD, then I6) exactly as an anchor is,
   * and `references[refIndex].located_at` becomes HEAD. In the in-repo shape
   * the Page and the code share commits, so nothing is stamped and nothing is
   * checked. Placement-only: it never moves the Freshness anchor, a hash or
   * an attestation, and never feeds Lag or a Drift git baseline. P5's interim
   * form of a per-Reference stamp.
   */
  stampsLocation: boolean;
};

const GENERATED: AcceptanceRules = {
  title: true,
  completeness: true,
  structure: true,
  crossLinks: true,
  codeWrappedCitations: true,
  citedFiles: true,
  stateCharts: "authored",
  errors: "first",
};
/** A reformat repairs a Page that may predate the title rule; a retitle would dangle its title-form links. */
const REFORMATTED: AcceptanceRules = { ...GENERATED, title: false, citedFiles: false };
// Direct authoring already resolves the whole anchor strictly in save-page.
const DIRECT: AcceptanceRules = { ...GENERATED, citedFiles: false, errors: "accumulate" };
/**
 * Localized edits change no title, and are held to the rules a Page already
 * met when it was written, never to the structure rule it may predate.
 */
const LOCALIZED: AcceptanceRules = {
  title: false,
  completeness: true,
  structure: false,
  crossLinks: true,
  codeWrappedCitations: false,
  citedFiles: false,
  stateCharts: "authored",
  errors: "accumulate",
};
/**
 * A Revalidation attests evidence and writes no prose, so the Page keeps
 * exactly the State charts it holds.
 */
const ATTESTED: AcceptanceRules = { ...LOCALIZED, stateCharts: "carried" };
/**
 * Writes held to no authoring rule: the body is the one the write read, or
 * one CodeWiki rewrote or seeded itself. A seed is an Agent's purpose line
 * and a rewrite can turn text into a tag, which is why these rows carry the
 * Page's charts and never simply accept what the bytes hold.
 */
const NO_RULES: AcceptanceRules = {
  title: false,
  completeness: false,
  structure: false,
  crossLinks: false,
  codeWrappedCitations: false,
  citedFiles: false,
  stateCharts: "carried",
  errors: "accumulate",
};

/**
 * The write-intent truth table. This *is* the specification — the
 * test asserts these rows directly, so a policy drift is a failing test rather
 * than a Page written with the wrong evidence.
 *
 * A transaction's one rebuild is `awaited` when any Page it landed is, or when
 * it removed a Page: a structural change, an Area's jurisdiction and a
 * Category tier exist to change the forest and the reverse index the map
 * materializes, so reporting one done over a stale map reports the wrong
 * thing.
 */
export const PUBLICATION_POLICY: Record<
  PublicationIntentKind,
  PublicationPolicy
> = {
  generate: { capturesAnchor: true, capture: "lenient", verified: "clear", gate: true, accept: GENERATED, rebuild: "best-effort", stampsLocation: false },
  "regen-in-place": { capturesAnchor: true, capture: "lenient", verified: "clear", gate: true, accept: GENERATED, rebuild: "best-effort", stampsLocation: false },
  reformat: { capturesAnchor: true, capture: "lenient", verified: "clear", gate: true, accept: REFORMATTED, rebuild: "best-effort", stampsLocation: false },
  "direct-create": { capturesAnchor: true, capture: "lenient", verified: "clear", gate: true, accept: DIRECT, rebuild: "best-effort", stampsLocation: false },
  "direct-update": { capturesAnchor: true, capture: "lenient", verified: "clear", gate: true, accept: DIRECT, rebuild: "best-effort", stampsLocation: false },
  refresh: { capturesAnchor: true, capture: "strict", verified: "clear", gate: true, accept: LOCALIZED, rebuild: "best-effort", stampsLocation: false },
  revalidate: { capturesAnchor: true, capture: "strict", verified: "stamp", gate: true, accept: ATTESTED, rebuild: "best-effort", stampsLocation: false },
  "repair-anchor": { capturesAnchor: false, capture: "none", verified: "preserve", gate: false, accept: NO_RULES, rebuild: "awaited", stampsLocation: true },
  "link-rebind": { capturesAnchor: false, capture: "none", verified: "preserve", gate: true, accept: NO_RULES, rebuild: "best-effort", stampsLocation: false },
  "area-jurisdiction": { capturesAnchor: true, capture: "lenient", verified: "clear", gate: true, accept: NO_RULES, rebuild: "awaited", stampsLocation: false },
  "category-create": { capturesAnchor: true, capture: "none", verified: "clear", gate: true, accept: NO_RULES, rebuild: "awaited", stampsLocation: false },
  "structural-move": { capturesAnchor: false, capture: "none", verified: "preserve", gate: false, accept: NO_RULES, rebuild: "awaited", stampsLocation: false },
};

/**
 * The identity facts CodeWiki asserts about a Page. Supplied as *data* by the
 * flow that knows them (which id survives a regen, which parent the forest
 * gives it); never read back off the Agent's own frontmatter.
 */
export type PageIdentity = {
  id: string;
  provenance: Provenance;
  parent: string | null;
  /** Structural role. `null` leaves the content default implicit. */
  role: Role | null;
  purpose?: string;
  generatedBy: { agent_id: string; version: string | null };
};

/** A write intent plus its per-call data. */
export type PublicationIntent =
  | { kind: "generate"; identity: PageIdentity }
  | { kind: "regen-in-place"; identity: PageIdentity }
  /**
   * A regeneration sent to repair a Page that will not render or will not
   * scan: the write `regen-in-place` is, held to every authoring rule but
   * the title rule ({@link PUBLICATION_POLICY}).
   */
  | { kind: "reformat"; identity: PageIdentity }
  | { kind: "direct-create"; id: string; parent: string | null }
  | { kind: "direct-update"; id: string }
  /** Localized **Page refresh**: new prose, same identity. */
  | { kind: "refresh"; generatedBy: { agent_id: string; version: string | null } }
  /**
   * **Revalidation**: an attestation that unchanged prose still
   * describes changed source. It moves the verification stamp, never
   * authorship — a Revalidation is not a claim about who wrote the Page.
   */
  | { kind: "revalidate"; authority: "human" | "direct" }
  /**
   * Drift repair re-anchoring one Reference, `references[refIndex]`: its
   * hash and the Page's anchor are carried, never recaptured. In a Wiki
   * repository that Reference is stamped with a Location commit
   * ({@link PublicationPolicy.stampsLocation}); in-repo nothing is stamped.
   */
  | { kind: "repair-anchor"; refIndex: number }
  /**
   * A CrossLink rewritten in the body — repointed, unwrapped, or re-bound to a
   * merged target's id. The prose changes, so it is gated; nothing about the
   * Page's evidence does, so nothing is recaptured.
   */
  | { kind: "link-rebind" }
  /**
   * An **Area**'s jurisdiction being written: its stamped `references:` are the
   * record **Coverage** and Round-2 scoping read, so editing them re-anchors
   * the Page. `identity` present ⇒ the Area page is being created.
   */
  | { kind: "area-jurisdiction"; identity?: StructuralIdentity }
  /** A **Category** grouping page being created; reference-less by definition. */
  | { kind: "category-create"; identity: StructuralIdentity }
  /**
   * A frontmatter-only forest edit — a re-parent, or a child inheriting a
   * dissolved parent. It changes where a Page sits, never what it says or what
   * it cites, so it asserts no evidence and there is nothing new to render.
   */
  | { kind: "structural-move" };

/**
 * What a structural writer knows about a Page it mints: the id it reserved and
 * the purpose the reviewed plan gave it. Provenance, forest position, role and
 * attribution are policy, stamped from the intent ({@link identityFor}).
 */
export type StructuralIdentity = { id: string; purpose: string };

/** The intents a structural change writes under (`publication/commit.ts`). */
export type StructuralIntent = Extract<
  PublicationIntent,
  { kind: "link-rebind" | "structural-move" | "area-jurisdiction" | "category-create" }
>;

/**
 * Rank of the claim a structural write makes about a Page, strongest first. A
 * structural change can touch one Page twice (a re-filed Page whose link to a
 * dissolved one is rebound; a reclustered Area that also links to a dissolved
 * Area), and the two edits are one write under the stronger intent: a link
 * rewrite never downgrades a jurisdiction edit into hash-less citations
 * against an unadvanced anchor, nor a move a gated rebind. Exhaustive, so a
 * new structural kind is ranked on purpose rather than by default.
 */
export const STRUCTURAL_INTENT_STRENGTH: Record<StructuralIntent["kind"], number> = {
  "area-jurisdiction": 2,
  "category-create": 2,
  "link-rebind": 1,
  "structural-move": 0,
};

/** Direct authoring's attribution is policy, not something a caller may pass. */
const DIRECT_AUTHOR = { agent_id: "direct", version: null } as const;

/** Nor is a structural Page's: CodeWiki mints it, never an Agent. */
const STRUCTURAL_AUTHOR = { agent_id: "codewiki", version: null } as const;

/** The code-owned identity of a Page a structural change mints. */
function structuralIdentity(identity: StructuralIdentity, role: "area" | "category"): PageIdentity {
  return {
    id: identity.id,
    provenance: "structural",
    // Minted at root: filing an Area is the Category pass's move, and a
    // Category never nests.
    parent: null,
    role,
    purpose: identity.purpose,
    generatedBy: STRUCTURAL_AUTHOR,
  };
}

/* -------------------------------------------------------------------------- */
/* Branded results                                                             */
/* -------------------------------------------------------------------------- */

declare const anchorBrand: unique symbol;

/**
 * A Freshness anchor CodeWiki resolved and verified against the **Trunk**.
 *
 * Branded so it cannot be fabricated: a caller may *carry* one (grouped
 * generation resolves a single anchor and stamps every Page of the group with
 * the sha the Agent actually read) but cannot invent the sha it holds — the
 * hole COD-137 came through.
 */
export type ResolvedAnchor = {
  readonly [anchorBrand]: "publication";
  /**
   * The stamp as written: the first {@link LABEL_SHA_LENGTH} hex digits of
   * {@link full}. New stamps are 12 characters, enough to stay
   * unambiguous where git's own `--short` grows past 7.
   */
  readonly sha: string;
  /** HEAD's full sha: the commit I2 placed on the trunk line. */
  readonly full: string;
  readonly at: string;
  readonly trunk: string;
  /**
   * The line the stamp was verified on: the Tracking ref (`origin/main`) when
   * the clone has one, else the local trunk (`main`).
   */
  readonly ref: string;
  /**
   * Auto-detected policy this anchor's write may persist once its Page lands.
   * Carried with the anchor, so every Page a run stamps with it records the
   * same value; the integrators apply it, never {@link resolveAnchor}.
   */
  readonly policyWrites: PolicyWrites;
};

declare const preparedBrand: unique symbol;

/** A Page that has passed the whole acceptance core and may now be integrated. */
export type PreparedPage = {
  readonly [preparedBrand]: "publication";
  readonly title: string;
  /** Slug to overwrite, or null to claim a fresh one from the title. */
  readonly slug: string | null;
  readonly source: string;
  readonly intent: PublicationIntentKind;
  /**
   * Auto-detected policy to persist once this Page is on disk. The
   * integrators apply it after the Page write succeeds, so a refused or
   * failed write persists nothing.
   */
  readonly policyWrites: PolicyWrites;
  /**
   * The on-disk bytes this Page was judged against ({@link PrepareInput.prior}),
   * or null for a create. {@link publish} re-reads the Page under its lock and
   * refuses to write when the bytes moved, so no decision taken from them
   * (Monotone capture above all) outlives them.
   */
  readonly prior: string | null;
  /**
   * The absent evidence values a human's Missing-evidence confirmation let
   * this write replace, exactly as the Page stored them; empty
   * without one. An audit record for P6's `CodeWiki-Evidence-Replaced`
   * trailer, never written into the Page.
   */
  readonly evidenceReplaced: string[];
  /**
   * The Location commit this write stamped on the Reference it re-anchored,
   * as written: null for every write that stamps none, the
   * in-repo shape's repairs included.
   */
  readonly locatedAt: string | null;
};

/**
 * The Pages this module actually accepted.
 *
 * The type brand alone does not hold: `{ ...prepared, source: handStamped }`
 * carries the brand property into the spread result, so it typechecks with no
 * cast and no `unknown` — the transaction would take hand-stamped bytes
 * believing they had passed the gate. Membership here is minted only by
 * {@link prepare}, and a spread copy is a different object, so the check the
 * transaction runs is the one that means something.
 */
const accepted = new WeakSet<PreparedPage>();

/**
 * Refuse anything the transaction was handed that this module did not
 * accept. Its `write` calls it, so there is no path to disk that skips it.
 */
function assertPrepared(page: PreparedPage, context: string): void {
  if (accepted.has(page)) return;
  throw new Error(
    `${context}: refusing a Page that did not come from Publication. ` +
      `Every write is prepared by \`prepare\` — a copied or ` +
      `hand-assembled PreparedPage carries the type but not the acceptance.`,
  );
}

/**
 * Why an anchor was refused: never about the content, the caller or the Page
 * on disk. `shallow-history` is the clone's own: a shallow Wiki repository
 * clone cannot verify `code.root`, so it carries the Checkout
 * remedy (fetch full history) in `refusal`, with no values of any Page.
 */
type AnchorRefusal =
  | { code: "anchor-unavailable" | "off-trunk" | "configuration"; errors: string[] }
  | { code: "shallow-history"; errors: string[]; refusal: CheckoutRemedyRefusal };

/**
 * A resolved anchor, with the write-mode placement that verified it, so a
 * caller that places more values against the same clone need not open
 * another.
 */
export type AnchorResult =
  | { ok: true; anchor: ResolvedAnchor; placement: EvidencePlacement }
  | ({ ok: false } & AnchorRefusal);

export type PrepareResult =
  | { ok: true; page: PreparedPage }
  | ({ ok: false } & PublicationRefusal);

/* -------------------------------------------------------------------------- */
/* The anchor                                                                  */
/* -------------------------------------------------------------------------- */

/** What a verified HEAD is stamped as: a Page's anchor, or a repair's Location commit. */
type StampKind = "anchor" | "location";

type StampWords = {
  /** How a refusal opens. */
  refusing: string;
  /** What cannot be verified when git fails. */
  subject: string;
  /** Where to act once HEAD is on the trunk's line. */
  there: string;
  /** The remedy from a branch off the trunk's line. */
  mergeFirst: (trunk: string) => string;
};

/**
 * One set of words per stamp. A repair records where one Reference now lives,
 * so its refusal says so, and its remedy from a branch is to land the move on
 * the trunk before repairing: "commit the move, push, fetch, then repair".
 */
const STAMP_WORDS: Record<StampKind, StampWords> = {
  anchor: {
    refusing: "Refusing to anchor this Page",
    subject: "this Page's anchor",
    there: "document the change there",
    mergeFirst: (trunk) => `Merge to ${trunk} first, then document the change there.`,
  },
  location: {
    refusing: "Refusing to record where this Reference now lives",
    subject: "this Reference's Location commit",
    there: "repair there",
    mergeFirst: (trunk) =>
      `Commit the move, merge it to ${trunk}, push, fetch, then repair from the trunk.`,
  },
};

/**
 * Resolve and verify the **Freshness anchor** for an anchor-capturing write,
 * and the **Location commit** a repair stamps in a Wiki repository, which is
 * held to the same checks on the same HEAD.
 * I2: HEAD must lie exactly on the first-parent line of the
 * **Tracking ref** when the clone has one, else on the local **Trunk**'s, or
 * the write is refused naming where HEAD is.
 *
 * The Tracking ref is the line that survives. An unpushed commit on local
 * `main` passes a local-trunk check, and a squash or rebase on the remote then
 * strands it, so wherever a Tracking ref exists the stamp waits for a push
 * and a fetch ("An unpushed trunk commit cannot be stamped"). A HEAD
 * detached at `origin/main` over a stale local `main` may therefore write, and
 * so may a first-parent merge commit. Membership is exact, on HEAD's full sha;
 * nothing is matched by prefix.
 *
 * Exported so a caller can fail fast *before* spending an Agent run on a Page
 * that would be refused at publication, and so grouped generation can mint one
 * anchor for a whole group. {@link prepare} resolves its own when none is
 * given; it never re-derives a supplied one, because the anchor that belongs on
 * a Page is the commit the Agent actually read, not wherever HEAD drifted to
 * during a long run.
 *
 * Every fact comes from one write-mode placement (`placement`, or one opened
 * here), whose open already resolved the trunk: HEAD, the trunk and its two
 * tips are one snapshot. Writes nothing. A trunk that was auto-detected comes
 * back in `policyWrites` for the integrator to persist after the Page lands,
 * and only when the wiki dir exists and `authority` may persist policy
 * (never an Unattended run).
 *
 * In a Wiki repository the clone must first be the code repository the wiki
 * records (`code.root`): a mismatch or an unusable value is
 * `configuration`, a shallow clone that cannot check it is `shallow-history`
 * (fetch full history), and a check git could not finish is
 * `anchor-unavailable`. Where none is recorded, the trunk's first-parent root
 * comes back in `policyWrites.codeRoot` on the same terms as the trunk, and
 * only from a full-history clone of that shape, so the first accepted
 * interactive stamp records it.
 */
export async function resolveAnchor(opts: {
  cwd: string;
  wikiDir: string;
  git?: GitPort;
  now?: () => Date;
  authority: CallerAuthority;
  placement?: EvidencePlacement;
  /**
   * What the verified HEAD becomes: a Page's Freshness anchor (the default),
   * or the Location commit a repair stamps on the one Reference it re-points
   * The checks are the same; only the words differ, so a
   * repair's refusal speaks of the Reference it was recording.
   */
  stamp?: StampKind;
}): Promise<AnchorResult> {
  const git = opts.git ?? systemGit;
  const words = STAMP_WORDS[opts.stamp ?? "anchor"];
  const placement =
    opts.placement ??
    (await openEvidencePlacement(
      { cwd: opts.cwd, wikiDir: opts.wikiDir },
      { git, mode: "write" },
    ));
  const { facts } = placement;
  const refuse = (
    code: "anchor-unavailable" | "off-trunk" | "configuration",
    error: string,
  ): AnchorResult => ({
    ok: false,
    code,
    errors: [error],
  });

  const head = facts.head;
  if (!head) {
    return refuse(
      "anchor-unavailable",
      `${opts.cwd} has no HEAD commit CodeWiki can read: it is not a git repository, ` +
        `its HEAD is unborn, or git is unavailable. CodeWiki anchors every Page to a ` +
        `commit for drift detection.`,
    );
  }

  const shape = facts.shape;
  if (shape.kind === "unknown") {
    // A git failure says nothing about the layout, so it is retried; a layout
    // no retry can change is the reader's to correct.
    if (shape.cause === "git") {
      return refuse(
        "anchor-unavailable",
        `Git could not say where the wiki dir sits relative to the code repository, so ` +
          `${words.subject} cannot be verified. ${shape.why} Retry.`,
      );
    }
    return refuse(
      "configuration",
      `${words.refusing}: the wiki dir's place relative to the code repository ` +
        `cannot be decided. ${shape.why} Point the wiki dir at a directory of its own.`,
    );
  }

  // A clone the wiki's code.root rules out is refused on that alone, before
  // anything about its trunk: whatever else is wrong there (a trunk of
  // another name, a Tracking ref git could not settle) is another
  // repository's, and fixing it would still stamp the wrong code.
  if (facts.identityError) {
    return refuse("configuration", `${words.refusing}: ${facts.identityError}`);
  }

  // Before the line is chosen: with a Tracking ref git could not settle,
  // `facts.tracking` is null without meaning "none", and choosing the local
  // line on it would stamp an unpushed commit (I2). A declared trunk git
  // could not check is the same failure, never a policy to correct.
  const probe = facts.trunkProbeFailure;
  if (probe) {
    return refuse(
      "anchor-unavailable",
      probe.kind === "vanished"
        ? `${probe.ref} disappeared in ${opts.cwd} while CodeWiki was reading it (a concurrent ` +
            `fetch --prune or branch deletion), so ${words.subject} cannot be verified. Retry.`
        : facts.trunk === null
          ? `Cannot verify ${words.subject}: ${facts.configError ?? "the trunk did not resolve."}`
          : `Git could not say whether trunk "${facts.trunk}" has a Tracking ref in ${opts.cwd} ` +
            `(${causeText(probe.cause)}). A stamp must lie on the Tracking ref's first-parent ` +
            `line whenever the clone has one, so ${words.subject} cannot be ` +
            `verified. Retry.`,
    );
  }

  if (facts.configError !== null || facts.trunk === null) {
    const error = facts.configError ?? "No trunk resolved.";
    return refuse(
      "configuration",
      facts.trunkNotFound
        ? `${words.refusing}: there is no trunk to verify it on. ${error}`
        : `${words.refusing}: ${error}`,
    );
  }
  const trunk = facts.trunk;

  if (facts.tipsFailure) {
    return refuse(
      "anchor-unavailable",
      `Cannot read the tips of trunk "${trunk}" in ${opts.cwd} (${causeText(facts.tipsFailure)}), ` +
        `so ${words.subject} cannot be verified. Retry.`,
    );
  }

  const identity = codeRootRefusal(facts, trunk, words);
  if (identity) return identity;

  const member = await placement.membership(head);
  if (!member.ok) {
    return refuse(
      "anchor-unavailable",
      `Cannot read the first-parent history of trunk "${trunk}" in ${opts.cwd} ` +
        `(${causeText(member.cause)}), so ${words.subject} cannot be verified. Retry.`,
    );
  }

  const ref = facts.tracking ? facts.tracking.ref : trunk;
  const onLine = facts.tracking ? member.value.tracking : member.value.local;
  if (!onLine) {
    // On local <trunk> yet not on the Tracking ref's line. Unpushed only when
    // local <trunk> holds commits the Tracking ref lacks (a local basis); a
    // local trunk behind the Tracking ref has nothing to push, and HEAD on it
    // is in the Tracking ref's history through a merge's second parent.
    const onLocalOnly = facts.tracking !== null && member.value.local;
    const where: OffTrunkWhere = !onLocalOnly
      ? "elsewhere"
      : facts.basis?.kind === "local"
        ? "unpushed"
        : "merged";
    return refuse("off-trunk", await offTrunkMessage({ git, cwd: opts.cwd, head, trunk, ref, where, words }));
  }

  // Only a full-history clone of a Wiki repository names a root worth
  // recording: a shallow line ends at its boundary, and an in-repo or
  // undecided shape never reads or writes the key.
  const candidate =
    shape.kind === "wiki-repository" && !facts.shallow && facts.codeRoot.state === "not-recorded"
      ? facts.codeRoot.candidate
      : null;
  const mayPersist =
    (facts.trunkDetected || candidate !== null) &&
    (await wikiDirExists(opts.wikiDir)) &&
    mayPersistPolicy(opts.authority);
  const policyWrites: PolicyWrites = {};
  if (mayPersist && facts.trunkDetected) policyWrites.trunk = trunk;
  if (mayPersist && candidate !== null) policyWrites.codeRoot = candidate;
  const at = (opts.now?.() ?? new Date()).toISOString();
  return {
    ok: true,
    anchor: {
      sha: head.slice(0, LABEL_SHA_LENGTH),
      full: head,
      at,
      trunk,
      ref,
      policyWrites,
    } as ResolvedAnchor,
    placement,
  };
}

/**
 * Refuse a stamp from a clone that is not, or cannot be shown to be, the code
 * repository a Wiki repository records (`code.root`); null when
 * it is, when none is recorded, and in every other shape. A mismatch or an
 * unusable value always carries `identityError`, which resolveAnchor refuses
 * on before it reads the trunk; the case stays here so this switch alone
 * still refuses every state that rules the clone out.
 */
function codeRootRefusal(
  facts: EvidencePlacement["facts"],
  trunk: string,
  words: StampWords,
): AnchorResult | null {
  const { codeRoot } = facts;
  switch (codeRoot.state) {
    case "mismatch":
    case "invalid":
      return {
        ok: false,
        code: "configuration",
        errors: [`${words.refusing}: ${facts.identityError ?? "code.root does not match."}`],
      };
    case "unverifiable-shallow": {
      const message =
        `${words.refusing}: this clone of the code repository is shallow, so it ` +
        `cannot verify that it is the repository this wiki records (code.root), and a stamp ` +
        `from it could name code the wiki's own repository does not hold. ` +
        `${remedyInstruction("fetch-full-history", trunk)} Nothing was written.`;
      return {
        ok: false,
        code: "shallow-history",
        errors: [message],
        refusal: {
          remedy: "fetch-full-history",
          code: "shallow-history",
          values: [],
          readAt: null,
          message,
        },
      };
    }
    case "unchecked": {
      const why =
        codeRoot.cause === "no-basis"
          ? `trunk "${trunk}" has no line to check it on`
          : codeRoot.cause === "policy-unreadable"
            ? "policy.json could not be read"
            : causeText(codeRoot.cause);
      return {
        ok: false,
        code: "anchor-unavailable",
        errors: [
          `Cannot verify that ${facts.cwd} is the code repository this wiki records ` +
            `(code.root): ${why}, so ${words.subject} cannot be verified. Retry.`,
        ],
      };
    }
    case "n/a":
    case "not-recorded":
    case "verified":
      return null;
  }
}

function causeText(cause: Extract<GitAnswer<never>, { ok: false }>["cause"]): string {
  return gitCauseText(cause);
}

/**
 * Where an off-trunk HEAD is: on local `<trunk>` ahead of the Tracking ref
 * (`unpushed`), on a local `<trunk>` that is behind it and so already merged
 * into its history off the first-parent line (`merged`), or on neither line.
 */
type OffTrunkWhere = "unpushed" | "merged" | "elsewhere";

/**
 * Why HEAD may not be stamped, worded for where it is. An unpushed trunk
 * commit is on local `<trunk>` and simply not yet on the Tracking ref, so its
 * remedy is a push and a fetch, not a merge. A HEAD merged in
 * through a second parent has nothing to push, so a push would be rejected:
 * its remedy is to move onto the line. A branch or a detached HEAD elsewhere
 * is the trunk-only refusal, naming the line it missed.
 */
async function offTrunkMessage(at: {
  git: GitPort;
  cwd: string;
  head: string;
  trunk: string;
  /** The line HEAD missed: `origin/main`, or `main` when there is no Tracking ref. */
  ref: string;
  where: OffTrunkWhere;
  words: StampWords;
}): Promise<string> {
  const { trunk, ref, words } = at;
  const short = at.head.slice(0, LABEL_SHA_LENGTH);
  if (at.where === "unpushed") {
    return (
      `${words.refusing}: HEAD (${short}) is on local ${trunk} but not on ${ref}, ` +
      `the trunk every clone measures against. An unpushed commit can be squashed or ` +
      `rebased out of existence on the remote, and an anchor nothing can locate cannot ` +
      `support a Lag count. It is not stamped until it is on ${ref}: push it, ` +
      `fetch, and retry.`
    );
  }
  if (at.where === "merged") {
    return (
      `${words.refusing}: HEAD (${short}) is in ${ref}'s history, but only through ` +
      `a merge commit's second parent, not on its first-parent line, which is the line every ` +
      `stamp must lie on. Local ${trunk} is behind ${ref}, so there is nothing to ` +
      `push: check out the trunk (git switch --detach ${ref}) or fast-forward local ${trunk} ` +
      `(git merge --ff-only ${ref}), then retry.`
    );
  }
  const branch = await at.git.currentBranch(at.cwd);
  if (!branch.ok) {
    // The refusal stands on placement alone; only naming where HEAD is failed,
    // so neither a branch nor a detached HEAD is claimed, and both remedies
    // are offered.
    return (
      `${words.refusing}: HEAD (${short}) is not on the first-parent history of ${ref} ` +
      `(trunk "${trunk}"), and ${causeText(branch.cause)} naming the branch it is on. A ` +
      `commit off that line can be squashed out of existence, and an anchor nothing can ` +
      `locate cannot support a Lag count. From a branch: ` +
      `${words.mergeFirst(trunk)} From a detached HEAD: check out the trunk ` +
      `(git switch --detach ${ref}), then ${words.there}.`
    );
  }
  if (branch.value === "HEAD") {
    return (
      `${words.refusing}: HEAD is detached at ${short}, which is not on the ` +
      `first-parent history of ${ref} (trunk "${trunk}"). A commit off that line can be ` +
      `squashed out of existence, and an anchor nothing can locate cannot support a Lag ` +
      `count. Check out the trunk (git switch --detach ${ref}), then ` +
      `${words.there}.`
    );
  }
  return (
    `${words.refusing}: HEAD is on branch "${branch.value}", which is not on the ` +
    `first-parent history of ${ref} (trunk "${trunk}"). A branch commit can be squashed ` +
    `out of existence, and an anchor nothing can locate cannot support a Lag count. ` +
    `${words.mergeFirst(trunk)}`
  );
}

/* -------------------------------------------------------------------------- */
/* Stamping                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * Stamp the identity fields CodeWiki owns. Any values the Agent
 * emitted for these keys are overwritten: a regen that read them back would
 * orphan the Page, reset its Provenance, and let `type: overview` mint
 * structural **Area** status by omission.
 */
function applyIdentity(
  data: Record<string, unknown>,
  identity: PageIdentity,
): void {
  data.id = identity.id;
  data.provenance = identity.provenance;

  if (identity.parent === null) delete data.parent;
  else data.parent = identity.parent;

  // `content` is the inferred default everywhere except an `overview` lens,
  // where an absent role infers `area` (the Role migration window). So a
  // content overview must say so explicitly, and every other content Page
  // leaves the key off rather than storing a default.
  if (
    identity.role === null ||
    (identity.role === "content" && data.type !== "overview")
  ) {
    delete data.role;
  } else {
    data.role = identity.role;
  }

  if (identity.purpose !== undefined) {
    data.purpose = normalizePagePurpose(identity.purpose);
  }
  data.generated_by = { ...identity.generatedBy };
}

/** The identity an intent asserts, or null when it preserves what is on disk. */
function identityFor(intent: PublicationIntent): PageIdentity | null {
  switch (intent.kind) {
    case "generate":
    case "regen-in-place":
    case "reformat":
      return intent.identity;
    case "direct-create":
      return {
        id: intent.id,
        provenance: "direct",
        parent: intent.parent,
        // Direct-authored Pages are always content: structural Area and
        // Category roles belong to CodeWiki-owned flows.
        role: "content",
        generatedBy: DIRECT_AUTHOR,
      };
    case "area-jurisdiction":
      // Absent on an edit: an existing Area keeps every identity field it has.
      return intent.identity ? structuralIdentity(intent.identity, "area") : null;
    case "category-create":
      return structuralIdentity(intent.identity, "category");
    // The rest preserve origin, forest position and role — all Consolidation's
    // to change — and restamp at most the attribution below.
    default:
      return null;
  }
}

/**
 * Who a non-identity-asserting intent credits for the new prose, or null when
 * it changes no prose at all. Revalidation and repair deliberately return null:
 * neither is a claim about authorship.
 */
function attributionFor(
  intent: PublicationIntent,
): { agent_id: string; version: string | null } | null {
  switch (intent.kind) {
    case "direct-update":
      return DIRECT_AUTHOR;
    case "refresh":
      return intent.generatedBy;
    default:
      return null;
  }
}

function clearVerified(data: Record<string, unknown>): void {
  delete data.verified_at_sha;
  delete data.verified_at;
  delete data.verified_by;
  delete data.verified_source_clean;
}

/**
 * Where the wiki's own files show in the code repository's diff, as roots
 * relative to its top level: what a Revalidation's `verified_source_clean`
 * leaves out (on Revalidation's committed-and-clean rule). A Page
 * edit, the Page being revalidated included, is not a source change.
 *
 * - In-repo, the wiki dir (`wikiRel`): its Pages are the code repository's
 *   own tracked files.
 * - A Wiki repository the code repository records as a submodule, its
 *   gitlink (`gitlinkRel`), which the diff lists whenever the wiki's checkout
 *   moves or is dirty.
 * - Any other shape, nothing. Outside the work tree, cloned inside it without
 *   a gitlink, or ignored there, the wiki has no path of the code
 *   repository's to leave out, so whatever the diff lists is source; an
 *   undecided shape proves nothing.
 *
 * Taken from the shape, never from `relative(cwd, wikiDir)`: the Revalidation
 * lists dirty paths at the top level, which the source root may sit below,
 * and only the shape says whether the wiki dir belongs to that diff at all.
 */
function wikiOwnedRoots(shape: DeploymentShape | undefined): string[] {
  if (shape?.kind === "in-repo") return normalizedRoots([shape.wikiRel]);
  if (shape?.kind === "wiki-repository" && shape.gitlinkRel !== undefined) {
    return normalizedRoots([shape.gitlinkRel]);
  }
  return [];
}

/**
 * Drop every Reference's Location commit. A write that recaptures
 * a Reference deletes its `located_at`, since the fresh hashes describe the
 * working tree the new anchor stamps, not the commit the old location was
 * verified at. A carry keeps it.
 */
function dropLocationCommits(data: Record<string, unknown>): void {
  if (!Array.isArray(data.references)) return;
  for (const ref of data.references) {
    if (typeof ref === "object" && ref !== null && !Array.isArray(ref)) {
      delete (ref as Record<string, unknown>).located_at;
    }
  }
}

/**
 * Whether the intent writes over a Page that must already exist: an update, so
 * judging it needs the bytes on disk. A create names none; an Area edit
 * without an identity is an existing Area's. A repair re-anchors a Reference
 * of a Page on disk, and in a Wiki repository its Location stamp is judged
 * against that Page (I6); it names its prior in the in-repo shape too, since
 * the shape is known only once git is asked, and the prior is checked first.
 */
function updatesExisting(intent: PublicationIntent): boolean {
  switch (intent.kind) {
    case "direct-update":
    case "refresh":
    case "revalidate":
    case "regen-in-place":
    case "reformat":
    case "repair-anchor":
      return true;
    case "area-jurisdiction":
      return intent.identity === undefined;
    default:
      return false;
  }
}

/**
 * The Unattended fold-update refusal, worded once: prepare states it, and so does
 * a regeneration that refuses before its Agent is paid.
 */
export const UNATTENDED_REWRITE_REFUSAL =
  "An Unattended run may create Pages but never rewrite an existing one. " +
  "Nothing was written.";

/**
 * Why the caller's authority may not take this write, or null. An Unattended
 * run never fold-updates an existing Page (a Direct update, a
 * regeneration in place, a fold into an Area that is on disk, a Category
 * rewritten in place), never Revalidates, and never repairs an anchor, in
 * either shape (:100). The predicates fail closed, so an authority they do
 * not name is refused too.
 *
 * The two creating intents count by their prior, not their kind: a Category
 * pass reuses a matched Category in place under `category-create`, retitling
 * it, replacing its intro and restamping its anchor, which is as much a
 * rewrite of an existing Page as the Area edit beside it.
 */
function authorityRefusal(
  intent: PublicationIntent,
  prior: string | null,
  authority: CallerAuthority,
): string | null {
  const foldUpdate =
    intent.kind === "direct-update" ||
    intent.kind === "regen-in-place" ||
    intent.kind === "reformat" ||
    ((intent.kind === "area-jurisdiction" || intent.kind === "category-create") &&
      prior !== null);
  if (foldUpdate && !mayFoldUpdateExisting(authority)) {
    return UNATTENDED_REWRITE_REFUSAL;
  }
  if (intent.kind === "revalidate" && !mayRevalidate(authority)) {
    return "An Unattended run never Revalidates a Page. Nothing was written.";
  }
  if (intent.kind === "repair-anchor" && !mayRepairAnchor(authority)) {
    return (
      "An Unattended run never repairs a Reference's anchor: choosing among a " +
      "repair's ranked proposals is a human's call. Nothing was written."
    );
  }
  return null;
}

/**
 * The raw Reference a repair names, or null when `references[refIndex]` is
 * not a mapping on this Page: out of range, not an index, or not a Reference.
 */
function referenceAt(data: Record<string, unknown>, refIndex: number): Record<string, unknown> | null {
  if (!Number.isSafeInteger(refIndex) || refIndex < 0) return null;
  const refs = data.references;
  if (!Array.isArray(refs) || refIndex >= refs.length) return null;
  const ref: unknown = refs[refIndex];
  return typeof ref === "object" && ref !== null && !Array.isArray(ref)
    ? (ref as Record<string, unknown>)
    : null;
}

/** Every Reference and Capability path a Page's raw frontmatter cites, posix, deduped. */
function citedPaths(source: string): string[] {
  const data = splitPageRaw(source)?.data ?? {};
  const paths = new Set<string>();
  for (const key of ["references", "capabilities"] as const) {
    const entries = data[key];
    if (!Array.isArray(entries)) continue;
    for (const entry of entries) {
      const path = (entry as { path?: unknown } | null)?.path;
      if (typeof path === "string" && path) paths.add(toPosixPath(path));
    }
  }
  return [...paths].sort();
}

/**
 * Refuse an Unattended stamp over a cited path that is not committed and clean
 * at HEAD (an Unattended run's cited paths must be clean). The stamp
 * vouches that HEAD holds the code the Page describes, and a person is not
 * there to have meant the uncommitted edit. Git is asked only once the Page
 * cites something, and when it cannot list either view the write is refused
 * too, as page refresh refuses it: failing open would vouch for code nobody
 * checked.
 */
async function uncleanCitedPaths(
  source: string,
  git: GitPort,
  cwd: string,
): Promise<{ paths: string[]; message: string } | null> {
  const paths = citedPaths(source);
  if (paths.length === 0) return null;
  const unclean = uncleanSource(paths, await readSourceCleanliness(git, cwd));
  if (!unclean) return null;
  const rule =
    "An Unattended run's cited paths must be committed and clean against HEAD, " +
    "because its stamp vouches that HEAD holds the code the Page describes.";
  if (unclean.kind === "unknown") {
    return {
      paths: unclean.paths,
      message:
        `Git could not list uncommitted or untracked files, so CodeWiki cannot confirm that ` +
        `${subject(unclean.paths, "is", "are")} committed and clean. ${rule} Nothing was written.`,
    };
  }
  return {
    paths: unclean.paths,
    message:
      `${unclean.why}. ${rule} Land the change on the Trunk (or stash it), then run again. ` +
      `Nothing was written.`,
  };
}

/* -------------------------------------------------------------------------- */
/* Acceptance rules                                                            */
/* -------------------------------------------------------------------------- */

/** What an intent row's rules judge a Page against, beyond its own bytes. */
type AcceptanceContext = {
  /** Source root: where a backticked Citation's path is looked for. */
  cwd: string;
  git?: GitPort;
  /** The Routing map every CrossLink must resolve in, read only if a rule needs it. */
  map: RoutingMap | (() => Promise<RoutingMap>);
  /** Pages about to land beside this one, which a CrossLink may name by title. */
  knownPageTitles?: readonly string[];
  /**
   * The Page's bytes on disk, whose State charts the write keeps
   * ({@link PrepareInput.prior}). Absent or null: there is nothing to keep.
   */
  prior?: string | null;
  /** The chart ids an `authored` write removes on purpose ({@link PrepareInput.removedStateCharts}). */
  removedStateCharts?: readonly string[];
  /** The charts a `carried` write may add ({@link PrepareInput.carriedStateCharts}). */
  carriedStateCharts?: readonly StateChartModel[];
};

/**
 * A Direct-authoring draft is judged before CodeWiki has stamped it, so it has
 * no frontmatter yet: its title comes as data, and its map is optional.
 * Without one, CrossLink targets are left to {@link prepare}, which judges
 * them against the map the write read under its lock; an update may not read
 * the map before it holds the lock.
 */
type DraftAcceptanceContext = Omit<AcceptanceContext, "map"> & {
  title: string;
  map?: RoutingMap;
};

type AcceptanceResult =
  | { ok: true; title: string | null }
  | { ok: false; errors: string[] };

/**
 * An intent row's acceptance over a stamped Page's bytes: the renderability
 * gate when the row gates, and its authoring rules ({@link AcceptanceRules}),
 * in the row's error mode. On success it returns the Page's title.
 *
 * Exported for a writer that needs the verdict before {@link prepare}: one
 * whose Agent gets a retry, or whose caller gets an early refusal. It is the
 * judgement prepare passes again over the bytes it accepts.
 */
export async function checkAcceptance(
  kind: PublicationIntentKind,
  source: string,
  context: AcceptanceContext,
): Promise<AcceptanceResult> {
  const policy = PUBLICATION_POLICY[kind];
  let title = rawTitleOf(source);
  // What the gate's compile read. Undefined while no gate has passed: an
  // ungated row, or a gated Page the gate refused.
  let compiled: readonly StateChartModel[] | undefined;
  const errors = await runRules(policy.accept, source, {
    ...context,
    title: () => title,
    gate: async () => {
      if (!policy.gate) return [];
      const { checkPageRenderability } = await import("@/lib/wiki/page/renderability");
      const renderable = await checkPageRenderability(source);
      if (!renderable.ok) return renderable.errors;
      title = renderable.frontmatter.title;
      compiled = renderable.stateCharts;
      return [];
    },
    stateCharts: () =>
      stateChartErrors(policy.accept.stateCharts, source, {
        prior: context.prior ?? null,
        gated: policy.gate,
        compiled,
        removed: context.removedStateCharts ?? [],
        carriedIn: context.carriedStateCharts ?? [],
      }),
  });
  return errors.length === 0 ? { ok: true, title } : { ok: false, errors };
}

/** The State chart gate alone over a Page's bytes (`readPageStateCharts`). */
async function chartsOf(source: string) {
  const { readPageStateCharts } = await import("@/lib/wiki/page/compile-core");
  return readPageStateCharts(source);
}

const quoted = (ids: readonly string[]) => ids.map((id) => `"${id}"`).join(", ");

/**
 * The State chart rule ({@link AcceptanceRules.stateCharts}), decided from
 * what a compile read off the MDX tree, never from a scan of the text.
 *
 * First the gate. A gated row has run it inside the renderability gate, and
 * a refusal there is already among the errors. A row that is not gated runs
 * it here, so no write path puts a chart on disk that the gate refuses.
 *
 * Then what the write may do to the charts the Page on disk holds.
 */
async function stateChartErrors(
  rule: AcceptanceRules["stateCharts"],
  source: string,
  context: {
    prior: string | null;
    gated: boolean;
    compiled: readonly StateChartModel[] | undefined;
    removed: readonly string[];
    carriedIn: readonly StateChartModel[];
  },
): Promise<string[]> {
  let held = context.compiled;
  if (held === undefined) {
    // The renderability gate refused the Page and has said why.
    if (context.gated) return [];
    const read = await chartsOf(source);
    if (!read.ok) return read.errors;
    held = read.charts;
  }

  const prior = context.prior === null ? null : await chartsOf(context.prior);
  // A Page on disk whose charts the gate refuses renders none, so it holds none to keep.
  const kept = prior?.ok ? prior.charts : [];

  if (rule === "authored") {
    const ids = new Set(held.map((chart) => chart.id));
    const dropped = kept
      .map((chart) => chart.id)
      .filter((id) => !ids.has(id) && !context.removed.includes(id));
    return dropped.length === 0
      ? []
      : [
          `This Page owns the State chart${dropped.length === 1 ? "" : "s"} ${quoted(dropped)}, and the new body ` +
            `does not hold ${dropped.length === 1 ? "it" : "them"}. Keep every State chart the Page has, ` +
            `changed only where the source requires it: a Feature may link one. Removing a chart is ` +
            `said explicitly, never done by leaving it out.`,
        ];
  }

  const added = held.filter(
    (chart) =>
      !kept.some((before) => isDeepStrictEqual(before, chart)) &&
      !context.carriedIn.some((moved) => isDeepStrictEqual(moved, chart)),
  );
  const lost = kept.filter((chart) => !held.some((after) => isDeepStrictEqual(after, chart)));
  return [
    ...(added.length === 0
      ? []
      : [
          `This write carries the Page's body and may not add or change a State chart ` +
            `(${quoted(added.map((chart) => chart.id))}). A State chart is written by a write that authors the body.`,
        ]),
    ...(lost.length === 0
      ? []
      : [
          `This write would drop or change the State chart${lost.length === 1 ? "" : "s"} ` +
            `${quoted(lost.map((chart) => chart.id))} the Page holds. Nothing was written.`,
        ]),
  ];
}

/**
 * An intent row's acceptance over an unstamped draft body: its authoring
 * rules, with the component vocabulary standing in for the gate (a draft
 * cannot be compiled before its frontmatter exists; {@link prepare} gates
 * the stamped bytes).
 */
export async function checkDraftAcceptance(
  kind: PublicationIntentKind,
  body: string,
  context: DraftAcceptanceContext,
): Promise<string[]> {
  const policy = PUBLICATION_POLICY[kind];
  return runRules(policy.accept, body, {
    ...context,
    title: () => context.title,
    gate: async () => {
      if (!policy.gate) return [];
      const components = validateComponents(body);
      return components.ok ? [] : components.errors;
    },
    // A draft is not compiled: {@link prepare} judges its charts in the stamped bytes.
    stateCharts: () => [],
  });
}

/**
 * The one chain both entry points run. A backticked Citation comes first: it
 * explains why a Page cites less than its prose says, which nothing after it
 * can. Check generated Citation paths before compiling. Then the gate and
 * the State chart rule, decided from what a compile
 * read off the MDX tree. Then the title, completeness, structure, and
 * CrossLink targets last, since a link is the cheapest thing to fix once the
 * Page is otherwise sound.
 */
async function runRules(
  rules: AcceptanceRules,
  text: string,
  context: Omit<AcceptanceContext, "map"> & {
    map?: AcceptanceContext["map"];
    title: () => string | null;
    gate: () => Promise<string[]>;
    stateCharts: () => Promise<string[]> | string[];
  },
): Promise<string[]> {
  let resolver: RepositoryPathResolver | null = null;
  const getResolver = async () =>
    (resolver ??= await createRepositoryPathResolver(context.cwd, context.git ?? systemGit));
  const verdict = (result: { ok: true } | { ok: false; errors: string[] }) =>
    result.ok ? [] : result.errors;

  const steps: Array<() => Promise<string[]> | string[]> = [];
  if (rules.codeWrappedCitations) {
    steps.push(() =>
      codeWrappedCitationErrors(bodyAfterFrontmatter(text), context.cwd, getResolver),
    );
  }
  if (rules.citedFiles) {
    steps.push(() => citedFileErrors(bodyAfterFrontmatter(text), context.cwd));
  }
  steps.push(context.gate);
  steps.push(context.stateCharts);
  if (rules.title) steps.push(() => verdict(validateTitle(context.title() ?? "")));
  if (rules.completeness) steps.push(() => verdict(validatePageCompleteness(text)));
  if (rules.structure) steps.push(() => verdict(validatePageStructure(text)));
  const { map } = context;
  if (rules.crossLinks && map) {
    steps.push(async () => {
      const title = context.title();
      return validateCrossLinkTargets(text, typeof map === "function" ? await map() : map, [
        ...(title ? [title] : []),
        ...(context.knownPageTitles ?? []),
      ]);
    });
  }

  const errors: string[] = [];
  for (const step of steps) {
    const found = await step();
    errors.push(...found);
    if (found.length > 0 && rules.errors === "first") break;
  }
  return errors;
}

function rawTitleOf(source: string): string | null {
  const raw = splitPageRaw(source)?.data.title;
  return typeof raw === "string" ? raw : null;
}

/* -------------------------------------------------------------------------- */
/* prepare                                                                     */
/* -------------------------------------------------------------------------- */

type PrepareInput = {
  intent: PublicationIntent;
  /** The complete candidate MDX — frontmatter and body — to be accepted. */
  source: string;
  /** Source root: where References resolve and hash. */
  cwd: string;
  /** Wiki dir: policy, routing map, and the eventual write. */
  wikiDir: string;
  /** Existing slug to overwrite; omit to claim a fresh one from the title. */
  slug?: string | null;
  /**
   * Map for CrossLink id binding. Callers pass the snapshot their
   * flow reasoned about — the one loaded under the lock for an update, the one
   * generation began with for a fresh Page — so binding cannot silently
   * disagree with the duplicate check that preceded it.
   */
  map?: RoutingMap | null;
  /**
   * Pages about to land beside this one (an outline batch's siblings), which
   * a CrossLink may name by title before they are in the map.
   */
  knownPageTitles?: readonly string[];
  /**
   * The chart ids of State charts this write removes from the Page on
   * purpose. Only a write that authors the body may remove one, and only by
   * naming it: a body that merely leaves a chart out is refused
   * ({@link AcceptanceRules.stateCharts}).
   */
  removedStateCharts?: readonly string[];
  /**
   * State charts a structural change moves into this Page from a Page it
   * dissolves into it, as that Page held them. A `carried` write may add
   * exactly these: the chart moves with its Page's successor, unchanged, and
   * nothing else about the Page's charts may change.
   */
  carriedStateCharts?: readonly StateChartModel[];
  /**
   * A previously minted anchor to stamp instead of resolving a new one. Only
   * an anchor-capturing intent takes one: a Location commit is always the
   * HEAD a repair re-pointed its Reference against, resolved here.
   */
  anchor?: ResolvedAnchor;
  /**
   * Who this write acts for. Required: an omitted authority must
   * not quietly become a privileged one.
   */
  authority: CallerAuthority;
  /**
   * The Page's bytes exactly as they stand on disk, read under the wiki lock
   * this write holds, or null for a create (generate, direct-create,
   * category-create, an Area being created). Required for every intent, so no
   * caller can leave it out by accident.
   *
   * Monotone capture (I6) judges the stamp against the evidence
   * values these bytes hold, never against `source`: a candidate has often
   * rebuilt its References already, losing the very `located_at` values I6
   * protects. An update without it is refused rather than judged against the
   * candidate, and {@link publish} refuses to write once the Page on disk has
   * moved away from it.
   */
  prior: string | null;
  /**
   * A write-mode placement already opened on this target, for the anchor (or
   * the Location commit, and the shape that decides whether one is stamped),
   * Monotone capture and a Revalidation's clean check to reuse. Omit it and
   * {@link resolveAnchor} opens its own.
   * Open it for this write, never before an Agent run: its facts and trunk
   * lines are the clone as it stood when it opened.
   */
  placement?: EvidencePlacement;
  /**
   * A human's Missing-evidence confirmation: the one input that
   * lets a stamp replace evidence absent from a wiki repository's code clone.
   * Authority data for this call only, checked by Monotone capture against
   * this write's own placement, and never persisted. Any other write refuses
   * one: an Agent or an Unattended run as `forbidden`, a write that stamps
   * nothing over a Page on disk as `invalid`.
   */
  confirmation?: MissingEvidenceConfirmation;
  git?: GitPort;
  now?: () => Date;
};

/**
 * Run the acceptance core for one Page. Writes nothing: the result is either a
 * refusal the caller surfaces, or a {@link PreparedPage} for an integrator.
 *
 * Order is load-bearing. The caller's authority, the on-disk prior and the
 * Reference a repair names are checked before anything is read from git.
 * Monotone capture follows the anchor or the Location commit, since it judges
 * that stamp. Stamping precedes capture so the hashes
 * describe the Page that will exist; capture precedes the clean-path check
 * so an edit that landed before capture read the file is seen dirty; and
 * both precede the gate, so the gate and the intent's authoring rules judge the
 * exact bytes to be published rather than a draft that later mutates.
 */
export async function prepare(input: PrepareInput): Promise<PrepareResult> {
  const policy = PUBLICATION_POLICY[input.intent.kind];
  const { prior } = input;
  const git = input.git ?? systemGit;

  const forbidden = authorityRefusal(input.intent, prior, input.authority);
  if (forbidden) return { ok: false, code: "forbidden", errors: [forbidden] };

  if (prior === null && updatesExisting(input.intent)) {
    return {
      ok: false,
      code: "invalid",
      errors: [
        `No on-disk prior for an update (${input.intent.kind}): a write over an existing Page ` +
          `is judged against the Page as it stands on disk, never against its own candidate ` +
          `(Monotone capture).`,
      ],
    };
  }
  if (prior !== null && !input.slug) {
    // publish() compares the prior with the Page at this slug under its lock;
    // bytes read from a Page it cannot name would never be checked.
    return {
      ok: false,
      code: "invalid",
      errors: ["An on-disk prior needs the slug it was read from."],
    };
  }

  const repair = input.intent.kind === "repair-anchor" ? input.intent : null;
  if (repair) {
    // Unparseable bytes are refused below, as they are for every intent.
    const candidate = splitPageRaw(input.source);
    if (candidate && !referenceAt(candidate.data, repair.refIndex)) {
      return {
        ok: false,
        code: "invalid",
        errors: [
          `This Page has no Reference at index ${repair.refIndex} to re-anchor. Nothing was written.`,
        ],
      };
    }
  }

  let anchor: ResolvedAnchor | null = null;
  let anchorPlacement: EvidencePlacement | undefined = input.placement;
  if (policy.capturesAnchor) {
    if (input.anchor) {
      anchor = input.anchor;
    } else {
      const resolved = await resolveAnchor({
        cwd: input.cwd,
        wikiDir: input.wikiDir,
        git: input.git,
        now: input.now,
        authority: input.authority,
        placement: input.placement,
      });
      if (!resolved.ok) return resolved;
      anchor = resolved.anchor;
      anchorPlacement = resolved.placement;
    }
  }

  // A Location commit. The shape comes from this write's own
  // placement, never from a caller flag. In a Wiki repository a
  // reader whose clone sits between the Page's evidence and the repair would
  // read a false Broken, and a repair from a feature branch would pin a
  // location only that branch holds, so the stamp is HEAD, verified as an
  // anchor is (I2 on HEAD, then code.root) and judged by I6 below. The
  // in-repo shape's Page and code share commits: a repair there stamps and
  // checks nothing, carrying any `located_at` it holds, and a branch
  // repair stays valid. An undecided shape is refused by resolveAnchor, as
  // configuration for a layout and as a retry for a git failure.
  let location: ResolvedAnchor | null = null;
  if (policy.stampsLocation) {
    const placement =
      anchorPlacement ??
      (await openEvidencePlacement(
        { cwd: input.cwd, wikiDir: input.wikiDir },
        { git, mode: "write" },
      ));
    anchorPlacement = placement;
    if (placement.facts.shape.kind !== "in-repo") {
      const resolved = await resolveAnchor({
        cwd: input.cwd,
        wikiDir: input.wikiDir,
        git,
        now: input.now,
        authority: input.authority,
        placement,
        stamp: "location",
      });
      if (!resolved.ok) return resolved;
      location = resolved.anchor;
    }
  }
  /** The commit this write stamps, whichever field records it. */
  const stamp = anchor ?? location;

  if (input.confirmation && !stamp) {
    // Only a stamp replaces evidence; a carry keeps what the Page holds, and
    // so does an in-repo repair, where no value can be missing evidence.
    return {
      ok: false,
      code: "invalid",
      errors: [
        confirmationMisuseMessage(repair ? "in-repo" : { stampless: input.intent.kind }),
      ],
    };
  }

  // I6: a stamp may not move the Page's evidence behind a value it already
  // holds. A create holds none, so it opens no placement, unless it carries a
  // confirmation, which Monotone capture refuses on its own terms.
  let evidenceReplaced: string[] = [];
  if (stamp && (prior !== null || input.confirmation)) {
    const placement =
      anchorPlacement ??
      (await openEvidencePlacement(
        { cwd: input.cwd, wikiDir: input.wikiDir },
        { git, mode: "write" },
      ));
    anchorPlacement = placement;
    // A carried anchor was verified on an earlier placement. Should this one
    // find the clone is not the code repository the wiki records
    // (code.root), it places every value unknown, which I6
    // would let through: refuse as resolveAnchor would have.
    if (placement.facts.identityError) {
      return {
        ok: false,
        code: "configuration",
        errors: [`Refusing to anchor this Page: ${placement.facts.identityError}`],
      };
    }
    const monotone = await checkMonotoneCapture({
      prior,
      stamp: stamp.full,
      placement,
      authority: input.authority,
      git,
      // A repair's Location stamp keeps the Page's other evidence, which its
      // refusal says rather than promising a replacement.
      stamps: anchor ? "anchor" : "location",
      ...(input.confirmation ? { confirmation: input.confirmation } : {}),
      ...(input.now ? { now: () => input.now!().getTime() } : {}),
    });
    if (!monotone.ok) {
      const { refusal } = monotone;
      if (
        refusal.code === "invalid" ||
        refusal.code === "anchor-unavailable" ||
        refusal.code === "forbidden"
      ) {
        return { ok: false, code: refusal.code, errors: [refusal.message] };
      }
      return { ok: false, code: refusal.code, errors: [refusal.message], refusal };
    }
    evidenceReplaced = monotone.replaced;
  }

  // Raw, not schema-validated: the fields that would make this page valid are
  // the ones being stamped right now. The gate below is what decides validity.
  const split = splitPageRaw(input.source);
  if (!split) {
    return {
      ok: false,
      code: "invalid",
      errors: [
        "Page frontmatter is unparseable, so CodeWiki cannot stamp the fields it must own.",
      ],
    };
  }

  const identity = identityFor(input.intent);
  if (identity) {
    applyIdentity(split.data, identity);
  } else {
    const attribution = attributionFor(input.intent);
    if (attribution) split.data.generated_by = { ...attribution };
  }

  if (policy.verified === "clear") {
    clearVerified(split.data);
    if (anchor) {
      split.data.generated_at_sha = anchor.sha;
      split.data.generated_at = anchor.at;
    }
  } else if (policy.verified === "stamp") {
    // Revalidation moves the *verification* stamp and leaves the generation
    // stamp alone: the Page's prose was not rewritten, so its authorship and
    // origin commit are unchanged. The Freshness anchor becomes this one
    // (CONTEXT.md), which is why the Trunk rule still applies.
    const intent = input.intent as Extract<PublicationIntent, { kind: "revalidate" }>;
    // Asked at the top level: the attestation speaks for the whole work tree,
    // and the shape's roots below are relative to it.
    const top = await git.showToplevel(input.cwd);
    const dirty = top.ok ? await git.dirtyFiles(top.value) : top;
    // The wiki's own files are not source. Which paths are its own is this
    // write's shape to say: every Revalidation has a placement by now, from
    // its anchor or from Monotone capture over its prior, and without one
    // nothing is left out, so the source reads unclean. The list pairs no
    // renames (`dirtyFiles`), so a source file moved into the wiki dir still
    // leaves its old path here, and the source reads unclean.
    const wikiRoots = wikiOwnedRoots(anchorPlacement?.facts.shape);
    const dirtySource = dirty.ok
      ? dirty.value.filter((path) => !belowRoot(path, wikiRoots, { foldCase: CASE_INSENSITIVE_FS }))
      : undefined;
    split.data.verified_at_sha = anchor!.sha;
    split.data.verified_at = anchor!.at;
    split.data.verified_by = intent.authority;
    split.data.verified_source_clean = dirtySource !== undefined && dirtySource.length === 0;
  }

  if (policy.capture !== "none") dropLocationCommits(split.data);

  if (location && repair) {
    // The Reference was found in these same bytes before git was asked. The
    // stamp is CodeWiki's own, as written (12 characters); whatever the
    // candidate held there is replaced, never trusted.
    referenceAt(split.data, repair.refIndex)!.located_at = location.sha;
  }

  let source = joinPage(split.data, split.body);

  // Bind CrossLinks to target ids before capture and the gate, so the bytes
  // those two see are the bytes that land on disk.
  if (input.map) source = bindCrossLinkIds(source, input.map);

  if (policy.capture === "strict") {
    const captured = await captureReferenceHashesStrict(source, input.cwd);
    if (!captured.ok) {
      return { ok: false, code: "invalid", errors: captured.errors };
    }
    source = captured.source;
  } else if (policy.capture === "lenient") {
    source = await captureReferenceHashes(source, input.cwd);
  }

  if (policy.capturesAnchor && requiresCleanCitedPaths(input.authority)) {
    const unclean = await uncleanCitedPaths(source, git, input.cwd);
    if (unclean) {
      return { ok: false, code: "unclean-source", errors: [unclean.message], paths: unclean.paths };
    }
  }

  // The row's whole acceptance over the exact bytes to be published. CrossLink
  // targets resolve in the map the flow reasoned about, else in the Pages on
  // disk now.
  const acceptance = await checkAcceptance(input.intent.kind, source, {
    cwd: input.cwd,
    git,
    map: input.map ?? (() => loadOrBuildRoutingMapReadOnly(input.wikiDir)),
    knownPageTitles: input.knownPageTitles,
    prior,
    removedStateCharts: input.removedStateCharts,
    carriedStateCharts: input.carriedStateCharts,
  });
  if (!acceptance.ok) return { ok: false, code: "invalid", errors: acceptance.errors };
  const title = acceptance.title ?? "";

  // A carried anchor was minted under its own authority. This write's is
  // checked again, so an anchor minted for a person persists nothing when an
  // Unattended caller carries it. A Location stamp detects policy
  // as an anchor does, so a Wiki repository's first accepted repair records
  // its code.root too.
  const policyWrites: PolicyWrites =
    stamp && mayPersistPolicy(input.authority) ? { ...stamp.policyWrites } : {};
  const page = {
    title,
    slug: input.slug ?? null,
    source,
    intent: input.intent.kind,
    policyWrites,
    prior,
    evidenceReplaced,
    locatedAt: location?.sha ?? null,
  } as PreparedPage;
  accepted.add(page);
  return { ok: true, page };
}

/** One Page of a structural change, with the intent that explains its edit. */
type StructuralDraft = {
  slug: string;
  source: string;
  intent: StructuralIntent;
  /**
   * The Page's bytes as the structural transaction read them under its lock,
   * or null for a Page it creates ({@link PrepareInput.prior}).
   */
  prior: string | null;
  /** The charts it takes from a Page the change dissolves into it ({@link PrepareInput.carriedStateCharts}). */
  carriedStateCharts?: readonly StateChartModel[];
};

/**
 * Prepare every Page of a structural change. One refusal fails the batch: a
 * merge or a re-cluster is a single reviewed decision, and publishing the half
 * of it that happened to pass would leave the forest in a state nobody
 * approved.
 */
export async function prepareStructural(
  drafts: readonly StructuralDraft[],
  target: {
    cwd: string;
    wikiDir: string;
    /** The one authority the whole batch acts for. */
    authority: CallerAuthority;
    git?: GitPort;
    now?: () => Date;
  },
): Promise<{ ok: true; pages: PreparedPage[] } | ({ ok: false } & PublicationRefusal)> {
  // One anchor for the whole change. A reviewed re-cluster is a single
  // decision, so its Pages should carry a single Freshness anchor — resolving
  // per draft would stamp N different timestamps, pay N sets of git round
  // trips, and let a HEAD move land mid-transaction.
  let anchor: ResolvedAnchor | undefined;
  let placement: EvidencePlacement | undefined;
  if (drafts.some((draft) => PUBLICATION_POLICY[draft.intent.kind].capturesAnchor)) {
    const resolved = await resolveAnchor({
      cwd: target.cwd,
      wikiDir: target.wikiDir,
      git: target.git,
      now: target.now,
      authority: target.authority,
    });
    if (!resolved.ok) return resolved;
    anchor = resolved.anchor;
    placement = resolved.placement;
  }

  const pages: PreparedPage[] = [];
  for (const draft of drafts) {
    const result = await prepare({
      intent: draft.intent,
      source: draft.source,
      prior: draft.prior,
      carriedStateCharts: draft.carriedStateCharts,
      slug: draft.slug,
      cwd: target.cwd,
      wikiDir: target.wikiDir,
      git: target.git,
      now: target.now,
      anchor,
      authority: target.authority,
      placement,
    });
    if (!result.ok) {
      return { ...result, errors: result.errors.map((error) => `${draft.slug}: ${error}`) };
    }
    pages.push(result.page);
  }
  return { ok: true, pages };
}

/* -------------------------------------------------------------------------- */
/* The wiki transaction                                                        */
/* -------------------------------------------------------------------------- */

/** Where a Page landed. */
export type WrittenPage = { slug: string; path: string };

/** What one flush landed, in the order it was staged. */
type Landed = {
  written: WrittenPage[];
  /** Per staged removal: whether a file was there to remove. */
  removed: boolean[];
};

type TransactionOptions = {
  /** Names the transaction in a refusal and in a rebuild-failure report. */
  context: string;
  /** Surfaces a best-effort rebuild failure through a caller's own telemetry. */
  onRebuildFailure?: (message: string) => void;
};

/**
 * The one way a Page reaches or leaves the wiki dir. Stage what a
 * flow decided, then land it:
 *
 *   - {@link WikiTransaction.flush} lands what is staged now, without the
 *     rebuild: every prior is re-read first ({@link assertPriorStands}), so
 *     the staged set is all-or-nothing; then every write, the policy the
 *     writes' anchor detected, and only then every removal, so a crash
 *     midway never leaves a link pointing at a Page already gone.
 *     A batch flushes once per member, so one refused Page does not refuse
 *     its siblings.
 *   - {@link WikiTransaction.commit} flushes the rest, keeps the wiki dir's
 *     git hygiene, and rebuilds the Routing map once.
 *     The rebuild is awaited, a failure failing the commit, when any Page
 *     the transaction landed has an `awaited` row or it removed a Page;
 *     otherwise it is best-effort: the Pages are on disk and the map is a
 *     cache the next write heals.
 *
 * Both run under the wiki write lock, which is re-entrant, so a flow that
 * read its priors under the lock lands in the same critical section and the
 * rebuilt map sees every write beside it and no half of a concurrent change
 * A committed transaction takes nothing more.
 */
export type WikiTransaction = {
  /** Stage an accepted Page: over its prior, at a slug it claims, or as a fresh claim. */
  write(page: PreparedPage): void;
  /** Stage the removal of a Page; it lands after every write of its flush. */
  delete(slug: string): void;
  flush(): Promise<Landed>;
  commit(): Promise<Landed & { map: RoutingMap | null }>;
};

export function openWikiTransaction(wikiDir: string, opts: TransactionOptions): WikiTransaction {
  let writes: PreparedPage[] = [];
  let removals: string[] = [];
  let landedAny = false;
  let rebuild: RebuildPolicy = "best-effort";
  let committed = false;
  const stillOpen = () => {
    if (committed) throw new Error(`${opts.context}: this wiki transaction has already committed.`);
  };

  const flush = (): Promise<Landed> =>
    withWikiWrite(wikiDir, async () => {
      stillOpen();
      const pages = writes;
      const slugs = removals;
      writes = [];
      removals = [];
      // Every prior before the first write: a moved Page, or a file standing
      // where a create meant to go, refuses the whole flush before anything
      // lands. The lock can degrade to none when another writer holds it too
      // long, and then this re-read is what stands between the flush and
      // bytes another writer landed since this flow read them.
      await Promise.all(pages.map((page) => assertPriorStands(page, wikiDir)));
      if (pages.length > 0 || slugs.length > 0) landedAny = true;
      if (slugs.length > 0 || pages.some((page) => PUBLICATION_POLICY[page.intent].rebuild === "awaited")) {
        rebuild = "awaited";
      }
      // Each write touches only its own slug, so the named ones land side by
      // side; fresh claims go one at a time, in staged order, so their slug
      // suffixes are deterministic.
      const written: WrittenPage[] = new Array(pages.length);
      await Promise.all(
        pages.map(async (page, index) => {
          if (page.slug !== null) written[index] = await writeAt(page, page.slug, wikiDir);
        }),
      );
      for (const [index, page] of pages.entries()) {
        if (page.slug === null) written[index] = await claimSlug(page, wikiDir);
      }
      // Only now that the Pages are on disk: a write refused or failed before
      // this point persists no policy. Pages prepared together
      // share one anchor, so the union is that anchor's writes.
      if (pages.length > 0) {
        await persistPolicyWrites(
          wikiDir,
          Object.assign({}, ...pages.map((page) => page.policyWrites)),
          opts.context,
        );
      }
      const removed = await Promise.all(slugs.map((slug) => removePageFile(slug, wikiDir)));
      return { written, removed };
    });

  return {
    write(page) {
      stillOpen();
      assertPrepared(page, opts.context);
      writes.push(page);
    },
    delete(slug) {
      stillOpen();
      // Refused before a path is derived from it, so `../` never reaches unlink.
      if (!isValidSlug(slug)) throw new Error(`Invalid slug "${slug}"`);
      removals.push(slug);
    },
    flush,
    commit: () =>
      withWikiWrite(wikiDir, async () => {
        const landed = await flush();
        committed = true;
        if (!landedAny) return { ...landed, map: null };
        await ensureWikiDirHygieneBestEffort(wikiDir, opts.context);
        if (rebuild === "awaited") return { ...landed, map: await writeRoutingMap(wikiDir) };
        const map = await writeRoutingMap(wikiDir).catch((error: unknown) => {
          reportRoutingMapRebuildFailure(opts.context, error, opts.onRebuildFailure);
          return null;
        });
        return { ...landed, map };
      }),
  };
}

type PublishOptions = TransactionOptions & { wikiDir: string };

/**
 * Land one accepted Page: a transaction of one write. A Page prepared against
 * bytes on disk is written only while those bytes still stand, and a create
 * at a named slug only while no file stands there; otherwise it throws
 * {@link PageRevisionConflict} and writes nothing. A caller that read them
 * under the lock it publishes in always passes; one that prepared outside it
 * (a regeneration, which cannot hold the lock through an Agent run) is caught
 * here instead of overwriting a Page nobody judged.
 */
export async function publish(page: PreparedPage, opts: PublishOptions): Promise<WrittenPage> {
  const transaction = openWikiTransaction(opts.wikiDir, opts);
  transaction.write(page);
  const { written } = await transaction.commit();
  return written[0]!;
}

/**
 * Throw {@link PageRevisionConflict} unless the slug `page` names still holds
 * exactly what it was prepared against: its prior's bytes, or, for a create
 * at a slug the writer chose (a Category or an Area), no file at all. A
 * create never replaces a file: `loadPageDocs` skips a Page whose frontmatter
 * does not parse, so a slug can look free while a human's Page stands there
 * (a stamp never lands over evidence nobody judged). A fresh slug
 * is claimed atomically at write time instead.
 */
async function assertPriorStands(page: PreparedPage, wikiDir: string): Promise<void> {
  if (page.slug === null) return;
  const current = await readPage(page.slug, wikiDir);
  if (page.prior === null) {
    if (current !== null) throw new PageRevisionConflict(page.slug, "taken");
    return;
  }
  if (current?.source !== page.prior) throw new PageRevisionConflict(page.slug);
}

/**
 * Write an accepted Page at the slug it was prepared for: over its prior, or
 * as a create that claims the slug atomically and never replaces a file, so a
 * Page that appeared after {@link assertPriorStands} looked is refused too.
 */
async function writeAt(page: PreparedPage, slug: string, wikiDir: string): Promise<WrittenPage> {
  try {
    return await writePageFile(slug, page.source, wikiDir, { overwrite: page.prior !== null });
  } catch (err) {
    if (err instanceof PageExistsError) throw new PageRevisionConflict(slug, "taken");
    throw err;
  }
}

/** How many times a lost slug race is re-resolved before giving up. */
const SLUG_CLAIM_ATTEMPTS = 5;

/**
 * Claim a fresh slug from the title. A retry loop rather than a
 * check-then-write because `resolveSlug` and the write are separate acts and
 * the MCP server is a separate process: the atomic claim in
 * {@link writePageFile} is what decides, and the loser re-resolves.
 */
async function claimSlug(page: PreparedPage, wikiDir: string): Promise<WrittenPage> {
  for (let attempt = 0; ; attempt++) {
    const slug = await resolveSlug(page.title, wikiDir);
    try {
      return await writePageFile(slug, page.source, wikiDir, { overwrite: false });
    } catch (err) {
      if (!(err instanceof PageExistsError) || attempt >= SLUG_CLAIM_ATTEMPTS - 1) {
        throw err;
      }
    }
  }
}

/**
 * Apply what accepted Pages detected, after their writes landed and under the
 * wiki lock the transaction holds. Best-effort: the Page is already on disk,
 * so a failed policy write is reported rather than failing a write that
 * succeeded, and the next accepted write detects and persists it again. That
 * holds for `code.root` too: until a later write records it,
 * every read carries the basis fact "code identity not recorded", so the loss
 * is visible rather than silent, and nothing is checked against a wrong value.
 */
async function persistPolicyWrites(
  wikiDir: string,
  writes: PolicyWrites,
  context: string,
): Promise<void> {
  try {
    await applyPolicyWrites(wikiDir, writes);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    console.warn(
      `[publication] could not record the detected policy after ${context}; ` +
        `the Page is on disk and the next write retries: ${detail}`,
    );
  }
}

/** A non-overwrite write lost the slug to a file already standing there. */
class PageExistsError extends Error {
  constructor(slug: string, path: string) {
    super(`Page "${slug}" already exists at ${path}.`);
    this.name = "PageExistsError";
  }
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * The raw Page file write, private to the transaction so there is no bypass
 * to reach for. Atomic: the bytes are staged in a unique sibling and fsynced
 * (`atomicReplace`) before they publish, so a reader never sees a partial
 * file and a power loss cannot publish a torn Page. Creates the wiki dir if
 * it does not exist.
 *
 * Without `overwrite` the publish step is a *claim*: a hardlink, which fails
 * on an existing target, so two writes to one slug cannot silently clobber
 * each other and the loser gets a {@link PageExistsError}. With it, the
 * staged bytes replace the file by rename.
 */
async function writePageFile(
  slug: string,
  mdxSource: string,
  wikiDir: string,
  options: { overwrite: boolean },
): Promise<WrittenPage> {
  if (!isValidSlug(slug)) throw new Error(`Invalid slug "${slug}"`);
  const path = pagePath(wikiDir, slug);
  await mkdir(dirname(path), { recursive: true });

  if (options.overwrite) {
    await atomicReplace(path, mdxSource);
    return { slug, path };
  }

  // A claim cannot publish with `atomicReplace`'s rename, which would
  // clobber. It still stages through `atomicReplace` (the one place staged
  // bytes are fsynced), onto a sibling unique per write: concurrent writers to
  // one slug must not share a staging file, or one can publish the other's
  // half-written content.
  const staged = `${path}.${randomUUID()}.tmp`;
  await atomicReplace(staged, mdxSource);
  try {
    await link(staged, path);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "EEXIST") throw new PageExistsError(slug, path);
    // A filesystem without hardlinks: fall back to the best-effort
    // check-then-rename. Loses the atomic claim but keeps working.
    if (code === "EPERM" || code === "ENOSYS" || code === "EXDEV") {
      if (await fileExists(path)) throw new PageExistsError(slug, path);
      await rename(staged, path);
      return { slug, path };
    }
    throw err;
  } finally {
    await unlink(staged).catch(() => {});
  }
  return { slug, path };
}

/**
 * Remove a Page file: true when one was removed, false when it was already
 * gone (consolidation and discard re-run against a wiki a partial apply
 * already touched). The slug was validated when the removal was staged.
 */
async function removePageFile(slug: string, wikiDir: string): Promise<boolean> {
  try {
    await unlink(pagePath(wikiDir, slug));
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw err;
  }
}

/**
 * The Revalidation stamp a prepared Page carries, for the surface that has to
 * report what it just attested. Null for every intent that does not stamp one.
 */
export function preparedAttestation(
  page: PreparedPage,
): { verifiedAtSha: string; sourceClean: boolean } | null {
  const data = splitPageRaw(page.source)?.data;
  const sha = data?.verified_at_sha;
  if (typeof sha !== "string") return null;
  return { verifiedAtSha: sha, sourceClean: data?.verified_source_clean === true };
}
