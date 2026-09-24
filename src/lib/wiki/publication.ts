/**
 * **Publication** (CONTEXT.md, ADR-0047): the single flow by which any draft or
 * edit becomes an accepted **Page**.
 *
 * Seven writers used to open-code this tail — decide the anchor sha, stamp
 * identity and **Provenance**, capture **Reference** hashes, run the
 * renderability gate, claim a slug, rebuild the **Routing map** — and each
 * assembled a different subset. That is why clearing a **Revalidation**
 * attestation existed in two of them, why crosslink repair ran no gate, and why
 * COD-137 and COD-140 were the same missing module found twice, months apart.
 *
 * The split is between the *invariant* and the *transaction*:
 *
 *   - {@link prepare} owns everything that makes a Page acceptable — anchor,
 *     stamps, capture, gate — and returns a {@link PreparedPage} that no caller
 *     can construct. It performs no writes.
 *   - The integrators accept only a `PreparedPage`: {@link publish} (the
 *     content write — slug claim, lock, map rebuild) here, with the batch and
 *     structural transactions keeping their own proven shapes.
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
 * way, and the lock is re-entrant (ADR-0020).
 */

import { systemGit, type GitPort } from "@/lib/git";
// Straight from `capture`, not the `@/lib/drift` barrel: the barrel re-exports
// `repair`, which imports this module — a runtime cycle that only held because
// nothing on it is called at module evaluation (found by get_code_graph).
import { captureReferenceHashes, captureReferenceHashesStrict } from "@/lib/drift/capture";
import { joinPage, splitPageRaw } from "@/lib/drift/frontmatter";
import { bindCrossLinkIds } from "./crosslinks";
import { withWikiWrite } from "./expand-lock";
import { normalizePagePurpose } from "./page-purpose";
import { resolveTrunk } from "./policy";
import {
  reportRoutingMapRebuildFailure,
  writeRoutingMap,
  type RoutingMap,
} from "./routing-map";
import type { Provenance, Role } from "./schema";
import { ensureWikiDirHygieneBestEffort } from "./wiki-dir-hygiene";
import { PageExistsError, resolveSlug, writePage } from "./write";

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
export type CapturePolicy = "strict" | "lenient" | "none";

/**
 * What an intent does to the Revalidation attestation. `clear` on a create is a
 * no-op by construction — a new Page carries no attestation — which is why the
 * table needs no fourth "not applicable" state.
 */
export type VerifiedPolicy = "clear" | "preserve" | "stamp";

/**
 * Whether a failed **Routing map** rebuild fails the write. `best-effort` is
 * the general policy — Pages are the source of truth and the map is a cache
 * that the next structural write heals. `awaited` belongs to a write whose
 * whole purpose is the materialized index: a repaired anchor that never
 * reached `byFile`/`bySymbol` has not been repaired in any sense the caller
 * asked for.
 */
export type RebuildPolicy = "best-effort" | "awaited";

export type PublicationPolicy = {
  /**
   * Mints or advances the **Freshness anchor**, and is therefore subject to
   * ADR-0040's Trunk rule. False for intents that only rewrite an existing
   * Page's links or carry evidence already attested elsewhere.
   */
  capturesAnchor: boolean;
  capture: CapturePolicy;
  verified: VerifiedPolicy;
  /** The ADR-0007 renderability gate over the exact bytes to be published. */
  gate: boolean;
  rebuild: RebuildPolicy;
};

/**
 * The write-intent truth table (ADR-0047). This *is* the specification — the
 * test asserts these rows directly, so a policy drift is a failing test rather
 * than a Page written with the wrong evidence.
 *
 * Rows whose callers land in later stages of the COD-166 migration are declared
 * here already: the policy is the reviewed decision, and wiring a caller to an
 * existing row is a smaller, safer change than inventing the row alongside it.
 */
export const PUBLICATION_POLICY: Record<
  PublicationIntentKind,
  PublicationPolicy
> = {
  generate: { capturesAnchor: true, capture: "lenient", verified: "clear", gate: true, rebuild: "best-effort" },
  "regen-in-place": { capturesAnchor: true, capture: "lenient", verified: "clear", gate: true, rebuild: "best-effort" },
  "direct-create": { capturesAnchor: true, capture: "lenient", verified: "clear", gate: true, rebuild: "best-effort" },
  "direct-update": { capturesAnchor: true, capture: "lenient", verified: "clear", gate: true, rebuild: "best-effort" },
  refresh: { capturesAnchor: true, capture: "strict", verified: "clear", gate: true, rebuild: "best-effort" },
  revalidate: { capturesAnchor: true, capture: "strict", verified: "stamp", gate: true, rebuild: "best-effort" },
  "repair-anchor": { capturesAnchor: false, capture: "none", verified: "preserve", gate: false, rebuild: "awaited" },
  "link-rebind": { capturesAnchor: false, capture: "none", verified: "preserve", gate: true, rebuild: "best-effort" },
  "area-jurisdiction": { capturesAnchor: true, capture: "lenient", verified: "clear", gate: true, rebuild: "best-effort" },
  "category-create": { capturesAnchor: true, capture: "none", verified: "clear", gate: true, rebuild: "best-effort" },
  "structural-move": { capturesAnchor: false, capture: "none", verified: "preserve", gate: false, rebuild: "awaited" },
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
  /** Structural role (ADR-0032). `null` leaves the content default implicit. */
  role: Role | null;
  purpose?: string;
  generatedBy: { agent_id: string; version: string | null };
};

/**
 * A write intent plus its per-call data. Payload variants arrive as their
 * callers are migrated; {@link PUBLICATION_POLICY} already covers every kind.
 */
export type PublicationIntent =
  | { kind: "generate"; identity: PageIdentity }
  | { kind: "regen-in-place"; identity: PageIdentity }
  | { kind: "direct-create"; id: string; parent: string | null }
  | { kind: "direct-update"; id: string }
  /** Localized **Page refresh** (ADR-0039): new prose, same identity. */
  | { kind: "refresh"; generatedBy: { agent_id: string; version: string | null } }
  /**
   * **Revalidation** (ADR-0039): an attestation that unchanged prose still
   * describes changed source. It moves the verification stamp, never
   * authorship — a Revalidation is not a claim about who wrote the Page.
   */
  | { kind: "revalidate"; authority: "human" | "direct" }
  /** Drift repair re-anchoring one Reference; evidence is carried, not recaptured. */
  | { kind: "repair-anchor" }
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
  | { kind: "area-jurisdiction"; identity?: PageIdentity }
  /** A **Category** grouping page being created; reference-less by definition. */
  | { kind: "category-create"; identity: PageIdentity }
  /**
   * A frontmatter-only forest edit — a re-parent, or a child inheriting a
   * dissolved parent. It changes where a Page sits, never what it says or what
   * it cites, so it asserts no evidence and there is nothing new to render.
   */
  | { kind: "structural-move" };

/** Direct authoring's attribution is policy, not something a caller may pass. */
const DIRECT_AUTHOR = { agent_id: "direct", version: null } as const;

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
  readonly sha: string;
  readonly at: string;
  readonly trunk: string;
};

declare const preparedBrand: unique symbol;

/** A Page that has passed the whole acceptance core and may now be integrated. */
export type PreparedPage = {
  readonly [preparedBrand]: "publication";
  readonly id: string;
  readonly title: string;
  /** Slug to overwrite, or null to claim a fresh one from the title. */
  readonly slug: string | null;
  readonly source: string;
  readonly intent: PublicationIntentKind;
};

/**
 * The Pages this module actually accepted.
 *
 * The type brand alone does not hold: `{ ...prepared, source: handStamped }`
 * carries the brand property into the spread result, so it typechecks with no
 * cast and no `unknown` — an integrator would take hand-stamped bytes believing
 * they had passed the gate. Membership here is minted only by {@link prepare},
 * and a spread copy is a different object, so the check the integrators run
 * below is the one that means something.
 */
const accepted = new WeakSet<PreparedPage>();

/**
 * Refuse anything an integrator was handed that this module did not accept.
 * Both write transactions call it, so there is no path to disk that skips it.
 */
export function assertPrepared(page: PreparedPage, context: string): void {
  if (accepted.has(page)) return;
  throw new Error(
    `${context}: refusing a Page that did not come from Publication. ` +
      `Every write is prepared by \`prepare\` (ADR-0047) — a copied or ` +
      `hand-assembled PreparedPage carries the type but not the acceptance.`,
  );
}

/**
 * Why a draft was refused. `invalid` is the caller's to fix and resubmit;
 * `off-trunk` and `anchor-unavailable` are environment states that no retry of
 * the same content will clear.
 */
export type PublicationRefusal = {
  code: "invalid" | "anchor-unavailable" | "off-trunk";
  errors: string[];
};

export type AnchorResult =
  | { ok: true; anchor: ResolvedAnchor }
  | ({ ok: false } & PublicationRefusal);

export type PrepareResult =
  | { ok: true; page: PreparedPage }
  | ({ ok: false } & PublicationRefusal);

/* -------------------------------------------------------------------------- */
/* The anchor                                                                  */
/* -------------------------------------------------------------------------- */

/**
 * Resolve and verify the **Freshness anchor** for an anchor-capturing write
 * (ADR-0040): HEAD must sit on the local **Trunk**'s first-parent history, or
 * the write is refused naming the branch it was attempted from.
 *
 * Exported so a caller can fail fast *before* spending an Agent run on a Page
 * that would be refused at publication, and so grouped generation can mint one
 * anchor for a whole group. {@link prepare} resolves its own when none is
 * given; it never re-derives a supplied one, because the anchor that belongs on
 * a Page is the commit the Agent actually read, not wherever HEAD drifted to
 * during a long run.
 */
export async function resolveAnchor(opts: {
  cwd: string;
  wikiDir: string;
  git?: GitPort;
  now?: () => Date;
}): Promise<AnchorResult> {
  const git = opts.git ?? systemGit;

  const sha = await git.headSha(opts.cwd);
  if (!sha) {
    return {
      ok: false,
      code: "anchor-unavailable",
      errors: [
        `${opts.cwd} is not a git repository (or git is unavailable). ` +
          `CodeWiki anchors every Page to a commit for drift detection.`,
      ],
    };
  }

  const trunk = await resolveTrunk({
    wikiDir: opts.wikiDir,
    cwd: opts.cwd,
    git,
    persist: true,
  });
  if (!trunk.ok) {
    return { ok: false, code: "off-trunk", errors: [trunk.error] };
  }

  const onTrunk = await git.firstParentContains(opts.cwd, trunk.trunk, sha);
  if (onTrunk === null) {
    return {
      ok: false,
      code: "anchor-unavailable",
      errors: [
        `Cannot read the first-parent history of trunk "${trunk.trunk}" in ${opts.cwd}, ` +
          `so this Page's anchor cannot be verified.`,
      ],
    };
  }
  if (!onTrunk) {
    const branch = await git.currentBranch(opts.cwd);
    const where =
      !branch || branch === "HEAD"
        ? "a detached HEAD"
        : `branch "${branch}"`;
    return {
      ok: false,
      code: "off-trunk",
      errors: [
        `Refusing to anchor this Page: HEAD is on ${where}, which is not on the ` +
          `first-parent history of trunk "${trunk.trunk}". A branch commit can be ` +
          `squashed out of existence, and an anchor nothing can locate cannot support ` +
          `a Lag count (ADR-0040). Merge to ${trunk.trunk} first, then document the change there.`,
      ],
    };
  }

  const at = (opts.now?.() ?? new Date()).toISOString();
  return {
    ok: true,
    anchor: { sha, at, trunk: trunk.trunk } as ResolvedAnchor,
  };
}

/* -------------------------------------------------------------------------- */
/* Stamping                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * Stamp the identity fields CodeWiki owns (ADR-0013/0032). Any values the Agent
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
  // where an absent role infers `area` (ADR-0032 migration window). So a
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
      return intent.identity;
    case "direct-create":
      return {
        id: intent.id,
        provenance: "direct",
        parent: intent.parent,
        // Direct-authored Pages are always content: structural Area and
        // Category roles belong to CodeWiki-owned flows (ADR-0027/0032).
        role: "content",
        generatedBy: DIRECT_AUTHOR,
      };
    case "area-jurisdiction":
      // Absent on an edit: an existing Area keeps every identity field it has.
      return intent.identity ?? null;
    case "category-create":
      return intent.identity;
    // The rest preserve origin, forest position and role — all Consolidation's
    // to change — and restamp at most the attribution below.
    default:
      return null;
  }
}

/**
 * Who a non-identity-asserting intent credits for the new prose, or null when
 * it changes no prose at all. Revalidation and repair deliberately return null:
 * neither is a claim about authorship (ADR-0039).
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

/* -------------------------------------------------------------------------- */
/* prepare                                                                     */
/* -------------------------------------------------------------------------- */

export type PrepareInput = {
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
   * Map for CrossLink id binding (ADR-0013). Callers pass the snapshot their
   * flow reasoned about — the one loaded under the lock for an update, the one
   * generation began with for a fresh Page — so binding cannot silently
   * disagree with the duplicate check that preceded it.
   */
  map?: RoutingMap | null;
  /** A previously minted anchor to stamp instead of resolving a new one. */
  anchor?: ResolvedAnchor;
  git?: GitPort;
  now?: () => Date;
};

/**
 * Run the acceptance core for one Page. Writes nothing: the result is either a
 * refusal the caller surfaces, or a {@link PreparedPage} for an integrator.
 *
 * Order is load-bearing. Stamping precedes capture so the hashes describe the
 * Page that will exist; capture precedes the gate so the gate validates the
 * exact bytes to be published rather than a draft that later mutates.
 */
export async function prepare(input: PrepareInput): Promise<PrepareResult> {
  const policy = PUBLICATION_POLICY[input.intent.kind];

  let anchor: ResolvedAnchor | null = null;
  if (policy.capturesAnchor) {
    if (input.anchor) {
      anchor = input.anchor;
    } else {
      const resolved = await resolveAnchor({
        cwd: input.cwd,
        wikiDir: input.wikiDir,
        git: input.git,
        now: input.now,
      });
      if (!resolved.ok) return resolved;
      anchor = resolved.anchor;
    }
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
    const dirty = await (input.git ?? systemGit).dirtyFiles(input.cwd);
    split.data.verified_at_sha = anchor!.sha;
    split.data.verified_at = anchor!.at;
    split.data.verified_by = intent.authority;
    split.data.verified_source_clean = dirty !== null && dirty.length === 0;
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

  let title: string | null = null;
  if (policy.gate) {
    const { checkPageRenderability } = await import("./renderability");
    const renderable = await checkPageRenderability(source);
    if (!renderable.ok) {
      return { ok: false, code: "invalid", errors: renderable.errors };
    }
    title = renderable.frontmatter.title;
  }
  if (title === null) {
    const finalSplit = splitPageRaw(source);
    const raw = finalSplit?.data.title;
    title = typeof raw === "string" ? raw : "";
  }

  const id = identity?.id ?? (input.intent as { id: string }).id;
  const page = {
    id,
    title,
    slug: input.slug ?? null,
    source,
    intent: input.intent.kind,
  } as PreparedPage;
  accepted.add(page);
  return { ok: true, page };
}

/** One Page of a structural change, with the intent that explains its edit. */
export type StructuralDraft = {
  slug: string;
  source: string;
  intent: PublicationIntent;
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
    git?: GitPort;
    now?: () => Date;
  },
): Promise<{ ok: true; pages: PreparedPage[] } | ({ ok: false } & PublicationRefusal)> {
  // One anchor for the whole change. A reviewed re-cluster is a single
  // decision, so its Pages should carry a single Freshness anchor — resolving
  // per draft would stamp N different timestamps, pay N sets of git round
  // trips, and let a HEAD move land mid-transaction.
  let anchor: ResolvedAnchor | undefined;
  if (drafts.some((draft) => PUBLICATION_POLICY[draft.intent.kind].capturesAnchor)) {
    const resolved = await resolveAnchor({
      cwd: target.cwd,
      wikiDir: target.wikiDir,
      git: target.git,
      now: target.now,
    });
    if (!resolved.ok) return resolved;
    anchor = resolved.anchor;
  }

  const pages: PreparedPage[] = [];
  for (const draft of drafts) {
    const result = await prepare({
      intent: draft.intent,
      source: draft.source,
      slug: draft.slug,
      cwd: target.cwd,
      wikiDir: target.wikiDir,
      git: target.git,
      now: target.now,
      anchor,
    });
    if (!result.ok) {
      return {
        ok: false,
        code: result.code,
        errors: result.errors.map((error) => `${draft.slug}: ${error}`),
      };
    }
    pages.push(result.page);
  }
  return { ok: true, pages };
}

/* -------------------------------------------------------------------------- */
/* The content-write transaction                                               */
/* -------------------------------------------------------------------------- */

export type PublishOptions = {
  wikiDir: string;
  /**
   * Rebuild the **Routing map** after the write. Batches pass false: their
   * outer commit awaits one rebuild after every sibling has landed, instead of
   * one per Page.
   */
  rebuildRoutingMap?: boolean;
  /** Names this write in a rebuild-failure report. */
  context: string;
  /** Surfaces a rebuild failure through a caller's own telemetry. */
  onRebuildFailure?: (message: string) => void;
};

/** How many times a lost slug race is re-resolved before giving up. */
const SLUG_CLAIM_ATTEMPTS = 5;

/**
 * The content write: claim a slug, write the file, keep the wiki dir's git
 * hygiene, rebuild the map — one critical section, so a rebuild cannot publish
 * an `index.json` that omits the Page written beside it (ADR-0020). Batch
 * commits publish each member through here, so they get the hygiene too.
 * Re-entrant, so a caller that already holds the wiki lock (an update that
 * prepared under it) takes no second lock.
 *
 * Slug claiming is a retry loop rather than a check-then-write because
 * `resolveSlug` and the write are separate acts and the MCP server is a
 * separate process: the atomic claim in `writePage` is what actually decides,
 * and the loser re-resolves.
 */
export async function publish(
  page: PreparedPage,
  opts: PublishOptions,
): Promise<{ slug: string; path: string }> {
  const { wikiDir } = opts;
  assertPrepared(page, opts.context);
  return withWikiWrite(wikiDir, async () => {
    let written: { slug: string; path: string };
    if (page.slug !== null) {
      written = await writePage(page.slug, page.source, {
        wikiDir,
        overwrite: true,
      });
    } else {
      written = await claimSlug(page, wikiDir);
    }

    // Every Publication write keeps the wiki dir's git rules in place (ADR-0023
    // amendment), before the rebuild below records its key under `.cache/`.
    await ensureWikiDirHygieneBestEffort(wikiDir, opts.context);

    if (opts.rebuildRoutingMap !== false) {
      if (PUBLICATION_POLICY[page.intent].rebuild === "awaited") {
        // The materialized index *is* what this intent set out to change, so a
        // failed rebuild is a failed write rather than a cache to heal later.
        await writeRoutingMap(wikiDir);
      } else {
        // Best-effort by design: the Page is on disk and the map is a derived
        // cache, so a failed rebuild is reported and self-heals on the next
        // structural change rather than failing a write that already succeeded.
        await writeRoutingMap(wikiDir).catch((error) => {
          reportRoutingMapRebuildFailure(opts.context, error, opts.onRebuildFailure);
        });
      }
    }
    return written;
  });
}

async function claimSlug(
  page: PreparedPage,
  wikiDir: string,
): Promise<{ slug: string; path: string }> {
  for (let attempt = 0; ; attempt++) {
    const slug = await resolveSlug(page.title, wikiDir);
    try {
      return await writePage(slug, page.source, { wikiDir, overwrite: false });
    } catch (err) {
      if (!(err instanceof PageExistsError) || attempt >= SLUG_CLAIM_ATTEMPTS - 1) {
        throw err;
      }
    }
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
