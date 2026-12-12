/**
 * The Feature update: one Feature whose Map evidence reads Stale, judged again
 * by an Agent against the code as it is now, and written only after a person
 * reviews it.
 *
 * A local update, and nothing more. The Agent reads the changed evidence and
 * answers one of three things: the text the Feature says of itself is wrong
 * (and here is what is wrong), it still holds, or the change is structural and
 * this operation cannot make it. Its answer has no field for a Reference, a
 * link, a name or a Feature domain, so a local update cannot change what the
 * Feature is or what it cites: that is a structural repair, with its own
 * review. A structural answer stops at a review that writes nothing.
 *
 * Approving goes through the Map integrator, against the map revision the
 * proposal was built from. Only this Feature is marked verified, so the write
 * captures its evidence again and no other Feature's capture or verdict moves.
 *
 * The run records why it ran (the References that read Stale when it started)
 * and the Agent calls and tokens it spent.
 *
 * The Agent also sees the Features related to this one, with their goals and
 * boundaries: code is shared, and a view of one Feature can host another's
 * action, so without them the Agent takes a neighbour's behaviour for this
 * Feature's and asks to write it in.
 */

import { z } from "zod";
import type { Agent } from "@/lib/agents/agent";
import { generateValidatedJson } from "@/lib/agents/agent-json";
import { meteredAgent } from "@/lib/agents/metered";
import { emptyBucket, recordCall, type TokenBucket } from "@/lib/agents/token-usage";
import { contentHash, sourceFingerprint } from "@/lib/code/hash";
import { readProjectFile, sliceLines } from "@/lib/code/read-source";
import { defaultSymbolResolver } from "@/lib/code/symbol-index";
import { langForPath } from "@/lib/code/treesitter";
import { judgeFeatures } from "@/lib/drift/map-verdict";
import type { MapEvidenceVerdict } from "@/lib/drift/map-verdict-model";
import type { GitPort } from "@/lib/git";
import { createRunStore, type RunContext } from "@/lib/runs/run-store";
import type { RunSnapshot } from "@/lib/runs/run-model";
import type { FeatureId } from "@/lib/wiki/feature-map/id";
import { readFeatureMap } from "@/lib/wiki/feature-map/load";
import { findFeature } from "@/lib/wiki/feature-map/outline";
import { relatedFeatures, relateFeatures, type FeatureRelationReason } from "@/lib/wiki/feature-map/relations";
import type { FeatureMapRevision } from "@/lib/wiki/feature-map/revision";
import type { Feature, FeatureMap } from "@/lib/wiki/feature-map/schema";
import { diffFeatureMap, type FeatureChange } from "@/lib/wiki/map-integrator/diff";
import { draftOfMap, type FeatureMapDraft } from "@/lib/wiki/map-integrator/draft";
import { integrateFeatureMap, type MapWriteResult } from "@/lib/wiki/map-integrator/integrate";
import { matchesReaderCheckout, readerCheckoutToken } from "@/lib/wiki/workspace/checkout-token";
import { referenceUnitKey, sameReference, type ReferenceAnchor } from "@/lib/wiki/page/schema";
import { openEvidencePlacement } from "@/lib/wiki/placement/evidence-placement";
import {
  FEATURE_MAP_FORBIDDEN,
  mayWriteFeatureMap,
  type CallerAuthority,
} from "@/lib/wiki/publication/caller-authority";

export type FeatureUpdateStep = "judging" | "proposing" | "review";

/** A piece of the Feature's evidence that read Stale when the run started: why it ran. */
export type StaleEvidence = { reference: string; reason: string };

/**
 * What the Agent concluded, as a reviewer reads it:
 *
 * - `corrected`: the Feature's text is wrong, and `change` shows the new text;
 * - `still-true`: the code changed and the text still holds, so approving
 *   only captures the evidence again;
 * - `structural`: the change is one a local update cannot make, such as a
 *   Reference that no longer shows the Feature. Nothing can be approved.
 */
export type FeatureUpdateProposal = {
  outcome: "corrected" | "still-true" | "structural";
  /** The Agent's reason, in a sentence a reviewer reads. */
  reason: string;
  /** What an approval writes: the whole map with this Feature updated. Null for `structural`. */
  draft: FeatureMapDraft | null;
  /** The Feature's change as the review shows it. Null for `structural`. */
  change: Extract<FeatureChange, { kind: "changed" }> | null;
};

type ReviewedSource = {
  checkout: string;
  references: { reference: ReferenceAnchor; fingerprint: string }[];
};

type FeatureUpdateDetail = {
  reviewedSource: ReviewedSource | null;
  featureId: string;
  /** The Feature's name when the run started. */
  name: string;
  step: FeatureUpdateStep;
  failedStep?: FeatureUpdateStep;
  usage: TokenBucket;
  stale: StaleEvidence[];
  baseRevision: FeatureMapRevision | null;
  proposal: FeatureUpdateProposal | null;
};

export type FeatureUpdateSnapshot = RunSnapshot<FeatureUpdateDetail>;

export type FeatureUpdateInput = {
  cwd: string;
  wikiDir: string;
  agent: Agent;
  authority: CallerAuthority;
  featureId: string;
  /** The Feature's name, for the run's record before the map is read. */
  name: string;
  git?: GitPort;
  sleep?: (ms: number) => Promise<void>;
};

export type FeatureUpdateRefusal = {
  ok: false;
  code: "forbidden" | "not-found" | "conflict";
  message: string;
};

type Resolved = {
  map: FeatureMap;
  revision: FeatureMapRevision;
  feature: Feature;
  evidence: MapEvidenceVerdict[];
};

/** The refusal for a Feature whose evidence does not read Stale, worded for what it reads instead. */
function notStale(feature: Feature, state: string): string {
  switch (state) {
    case "fresh":
      return `"${feature.name}" reads Fresh: the code it cites matches its capture, so there is nothing to update.`;
    case "broken":
      return (
        `Evidence of "${feature.name}" no longer resolves. That needs a structural repair of the Feature, ` +
        "not an update of its text."
      );
    case "uncaptured":
      return `The evidence of "${feature.name}" was never captured, so nothing says it changed. Capture it first.`;
    default:
      return `Evidence of "${feature.name}" cannot be compared in this checkout, so nothing says it is Stale.`;
  }
}

/**
 * The Feature an update names, judged against the checkout now. Checked
 * before a run exists and again inside it. Reads only.
 */
export async function resolveFeatureUpdate(input: {
  cwd: string;
  wikiDir: string;
  authority: CallerAuthority;
  featureId: string;
  git?: GitPort;
}): Promise<({ ok: true } & Resolved) | FeatureUpdateRefusal> {
  if (!mayWriteFeatureMap(input.authority)) {
    return { ok: false, code: "forbidden", message: FEATURE_MAP_FORBIDDEN };
  }
  const read = await readFeatureMap(input.wikiDir);
  if (read.load.status !== "ok" || read.revision === null) {
    return { ok: false, code: "conflict", message: "This wiki has no Feature map that can be read." };
  }
  const { map } = read.load;
  const feature = findFeature(map, input.featureId as FeatureId);
  if (!feature) {
    return { ok: false, code: "not-found", message: `The Feature map holds no Feature ${input.featureId}.` };
  }
  const placement = await openEvidencePlacement(
    { cwd: input.cwd, wikiDir: input.wikiDir },
    input.git ? { git: input.git } : {},
  );
  const verdict = (await judgeFeatures([feature], { cwd: input.cwd, placement }))[feature.featureId]!;
  if (verdict.state !== "stale") return { ok: false, code: "conflict", message: notStale(feature, verdict.state) };
  return { ok: true, map, revision: read.revision, feature, evidence: verdict.evidence };
}

/** How much of one Reference's current code the prompt carries. */
const EVIDENCE_TEXT_BUDGET = 12_000;

/** The code a Reference names, as it reads now; null when it cannot be read. */
async function currentText(cwd: string, reference: ReferenceAnchor): Promise<string | null> {
  const file = await readProjectFile(cwd, reference.path);
  if (file.kind !== "ok") return null;
  let text: string | null = file.text;
  if (reference.kind === "lines") text = sliceLines(file.text, reference.lines);
  if (reference.kind === "symbol") {
    const lang = langForPath(reference.path);
    const resolved = lang ? await defaultSymbolResolver(file.text, lang, reference.symbol).catch(() => null) : null;
    text = resolved && !resolved.ambiguous ? resolved.text : null;
  }
  return text;
}

function excerpt(text: string): string {
  return text.length > EVIDENCE_TEXT_BUDGET
    ? `${text.slice(0, EVIDENCE_TEXT_BUDGET)}\n… (cut at ${EVIDENCE_TEXT_BUDGET} characters; read the file for the rest)`
    : text;
}

const text = z.string().refine((value) => value.trim().length > 0, "must not be empty.");

/**
 * What the Agent answers. Strict, and with no field for a Reference, a link,
 * a name or a Feature domain: a local update cannot change any of them.
 */
export const FeatureUpdateAnswerSchema = z.strictObject({
  outcome: z.enum(["corrected", "still-true", "structural"]),
  reason: text,
  userGoal: text.optional(),
  actor: text.optional(),
  expectedOutcome: text.optional(),
  boundary: text.optional(),
  nonGoals: z.array(text).optional(),
});

export type FeatureUpdateAnswer = z.infer<typeof FeatureUpdateAnswerSchema>;

const TEXT_FIELDS = ["userGoal", "actor", "expectedOutcome", "boundary", "nonGoals"] as const;

/** What the shape cannot say: a correction names a field, and the other outcomes name none. */
export function featureUpdateErrors(answer: FeatureUpdateAnswer): string[] {
  const named = TEXT_FIELDS.filter((field) => answer[field] !== undefined);
  if (answer.outcome === "corrected" && named.length === 0) {
    return ['A "corrected" answer gives the new text of at least one field.'];
  }
  if (answer.outcome !== "corrected" && named.length > 0) {
    return [`A "${answer.outcome}" answer changes no text: leave out ${named.join(", ")}.`];
  }
  return [];
}

/** Each piece of the Feature's evidence as the prompt shows it; a Stale one with its code as it is now. */
/** The prompt excerpt and full fingerprint must come from the same read. */
async function evidenceSections(cwd: string, resolved: Resolved) {
  const references: ReviewedSource["references"] = [];
  const sections: string[] = [];
  for (const entry of resolved.evidence) {
    const unit = referenceUnitKey(entry.reference);
    const now = await currentText(cwd, entry.reference);
    const held = resolved.feature.evidence.find(e => sameReference(e.reference, entry.reference))?.capture;
    if (now === null || (entry.status === "fresh" && held?.state === "captured" && held.contentHash !== contentHash(now))) {
      throw new Error(`Could not confirm ${unit} while preparing the update. Check the code again.`);
    }
    references.push({ reference: entry.reference, fingerprint: sourceFingerprint(now) });
    sections.push(entry.status === "stale"
      ? `### ${unit}\n\nStale: ${entry.reason}\n\n\`\`\`\`\n${excerpt(now)}\n\`\`\`\``
      : `### ${unit}\n\n${entry.status}: ${entry.reason}`);
  }
  return { sections, references };
}

async function reviewConflict(
  target: { cwd: string; wikiDir: string },
  review: ReviewedSource,
  featureId: string,
  planned?: FeatureMap,
): Promise<string | null> {
  if (!await matchesReaderCheckout(target, review.checkout).catch(() => false)) {
    return "The checkout or wiki changed since review. Reopen this Feature and check it again.";
  }
  const captures = planned?.features.find(f => f.featureId === featureId)?.evidence;
  for (const { reference, fingerprint } of review.references) {
    const current = await currentText(target.cwd, reference).catch(() => null);
    const capture = captures?.find(e => sameReference(e.reference, reference))?.capture;
    if (current === null || sourceFingerprint(current) !== fingerprint ||
        (planned && (capture?.state !== "captured" || capture.contentHash !== contentHash(current)))) {
      return `${referenceUnitKey(reference)} changed since the update was proposed. Check the code again before approving.`;
    }
  }
  return null;
}

/** Why a related Feature relates, in words: what it shares with the Feature checked. */
function sharedWords(reasons: readonly FeatureRelationReason[]): string {
  const words = reasons.map((reason) =>
    reason.kind === "state-chart"
      ? `the State chart ${reason.chartId}`
      : reason.kind === "hand-over"
        ? `a hand-over, from ${reason.from.name} to ${reason.to.name}`
        : reason.kind === "page"
          ? `a Page (${reason.pageId})`
          : `the source file ${reason.path}`,
  );
  return [...new Set(words)].join(", ");
}

/**
 * The Features related to `feature`, each with its goal and boundary, and the
 * rule that their behaviour is theirs. Empty when none relates.
 */
function relatedSection(map: FeatureMap, feature: Feature): string {
  const related = relatedFeatures(relateFeatures(map), feature);
  if (related.length === 0) return "";
  const entries = related.map(
    ({ feature: other, reasons }) =>
      `- ${other.name} (shares ${sharedWords(reasons)})\n  - User goal: ${other.userGoal}\n  - Boundary: ${other.boundary}`,
  );
  return `## Related Features

These Features share code, a Page or a State chart with this one, or a hand-over. What each of them does belongs to it, not to this Feature. Behaviour a related Feature claims is never a reason to correct this Feature or to call it structural, and an action of a related Feature shown inside this Feature's view does not make this Feature's text wrong.

${entries.join("\n")}

`;
}

function updatePrompt(input: {
  map: FeatureMap;
  feature: Feature;
  sections: readonly string[];
  errors: readonly string[];
}): string {
  const { feature, sections } = input;
  const retry =
    input.errors.length > 0
      ? `\n## Your previous answer was rejected\n\nFix every problem below and answer again in full:\n\n${input.errors
          .map((error) => `- ${error}`)
          .join("\n")}\n`
      : "";
  return `You are checking one Feature of a CodeWiki Feature map against the code as it is now. You are in the codebase directory and may read any file in it.

## The Feature

- Name: ${feature.name}
- User goal: ${feature.userGoal}
- Actor: ${feature.actor}
- Expected outcome: ${feature.expectedOutcome}
- Boundary: ${feature.boundary}
- Not part of it: ${feature.nonGoals.length > 0 ? feature.nonGoals.join("; ") : "none recorded"}

## Its evidence

Code the Feature cites changed since it was captured. Each Reference below says how it reads now; a Stale one shows its code as it is now.

${sections.join("\n\n")}

${relatedSection(input.map, feature)}## Your task

Read the changed code, and the code around it where you need to. Then decide whether what the Feature says of itself still holds:

- \`corrected\`: a field above is wrong now. Give the new text of each wrong field, and only those. Keep the rest as it is.
- \`still-true\`: the code changed, and every field above still holds.
- \`structural\`: the Feature itself changed in a way new text cannot say: a Reference no longer shows the Feature, the Feature split, merged with another or is gone, or it needs evidence it does not cite. Say what changed in \`reason\`, and when the Feature needs evidence it does not cite, name that code as path#symbol so a person can add it as a Reference. Do not try to make the change.

You cannot rename the Feature, move it to another Feature domain, or change its References, Pages or State charts. Write \`reason\` as one or two sentences for a person who reviews your answer.
${retry}
## Answer

Respond with only one JSON object:

\`\`\`json
{
  "outcome": "corrected | still-true | structural",
  "reason": "…",
  "userGoal": "only when outcome is corrected and this field is wrong",
  "actor": "…",
  "expectedOutcome": "…",
  "boundary": "…",
  "nonGoals": ["…"]
}
\`\`\``;
}

/** The draft an answer writes: the map as it is, with this Feature's text replaced and its evidence captured again. */
export function draftOfAnswer(map: FeatureMap, featureId: FeatureId, answer: FeatureUpdateAnswer): FeatureMapDraft {
  const draft = draftOfMap(map);
  const held = draft.features.find((entry) => entry.ref.kind === "existing" && entry.ref.featureId === featureId);
  if (!held) throw new Error(`The draft holds no Feature ${featureId}.`);
  if (answer.userGoal !== undefined) held.userGoal = answer.userGoal.trim();
  if (answer.actor !== undefined) held.actor = answer.actor.trim();
  if (answer.expectedOutcome !== undefined) held.expectedOutcome = answer.expectedOutcome.trim();
  if (answer.boundary !== undefined) held.boundary = answer.boundary.trim();
  if (answer.nonGoals !== undefined) held.nonGoals = answer.nonGoals.map((entry) => entry.trim());
  // The only Feature verified: the write captures its evidence, and no other's.
  held.verify = true;
  return draft;
}

async function executeFeatureUpdate(input: FeatureUpdateInput, ctx: RunContext<FeatureUpdateDetail>): Promise<void> {
  const checkout = await readerCheckoutToken(input);
  const resolved = await resolveFeatureUpdate(input);
  if (!resolved.ok) throw new Error(resolved.message);
  ctx.update((snapshot) => {
    snapshot.baseRevision = resolved.revision;
    snapshot.stale = resolved.evidence
      .filter((entry) => entry.status === "stale")
      .map((entry) => ({ reference: referenceUnitKey(entry.reference), reason: entry.reason }));
    snapshot.step = "proposing";
  });
  if (ctx.signal.aborted) return;

  // Read once: every attempt's prompt shows the same evidence.
  const { sections, references } = await evidenceSections(input.cwd, resolved);
  if (!await matchesReaderCheckout(input, checkout)) throw new Error("The checkout changed. Check the code again.");
  const agent = meteredAgent(input.agent, (call) => ctx.update((snapshot) => recordCall(snapshot.usage, call)));
  const outcome = await generateValidatedJson<FeatureUpdateAnswer, FeatureUpdateAnswer>({
    agent,
    label: "Feature update",
    cwd: input.cwd,
    signal: ctx.signal,
    attribution: { stage: "other", unit: "feature-map" },
    maxAttempts: 2,
    ...(input.sleep ? { sleep: input.sleep } : {}),
    buildPrompt: (errors) => updatePrompt({ map: resolved.map, feature: resolved.feature, sections, errors }),
    requiredKey: "outcome",
    schema: FeatureUpdateAnswerSchema,
    transform: (answer) => {
      const errors = featureUpdateErrors(answer);
      return errors.length > 0 ? { errors } : { value: answer };
    },
  });
  if (ctx.signal.aborted) return;
  if (!outcome.ok) throw new Error(outcome.error);

  const answer = outcome.value;
  const featureId = resolved.feature.featureId;
  let proposal: FeatureUpdateProposal = { outcome: "structural", reason: answer.reason.trim(), draft: null, change: null };
  if (answer.outcome !== "structural") {
    const draft = draftOfAnswer(resolved.map, featureId, answer);
    const change = diffFeatureMap(resolved.map, draft).features.find(
      (entry): entry is Extract<FeatureChange, { kind: "changed" }> =>
        entry.kind === "changed" && entry.featureId === featureId,
    );
    proposal = { outcome: answer.outcome, reason: answer.reason.trim(), draft, change: change ?? null };
  }
  ctx.update((snapshot) => {
    snapshot.step = "review";
    snapshot.reviewedSource = { checkout, references };
    snapshot.proposal = proposal;
  });
}

const store = createRunStore<FeatureUpdateDetail, FeatureUpdateInput>({
  kind: "feature-update",
  initialDetail: (input) => ({
    featureId: input.featureId,
    name: input.name,
    step: "judging",
    usage: emptyBucket(),
    stale: [],
    baseRevision: null,
    reviewedSource: null,
    proposal: null,
  }),
  execute: executeFeatureUpdate,
  onTerminal: (snapshot) => {
    if (snapshot.phase === "error") snapshot.failedStep = snapshot.step;
  },
  // A proposal waits for its reviewer, as a Feature map proposal does.
  retention: { ttlMs: 24 * 60 * 60_000 },
});

export function startFeatureUpdate(
  input: FeatureUpdateInput,
  deps?: Parameters<typeof store.start>[1],
): { ok: boolean; snapshot: FeatureUpdateSnapshot } {
  return store.start(input, deps);
}

export function getFeatureUpdate(projectPath: string): FeatureUpdateSnapshot | null {
  return store.get(projectPath);
}

export function cancelFeatureUpdate(projectPath: string, runId?: string): FeatureUpdateSnapshot | null {
  return store.cancel(projectPath, runId);
}

/** Test-only cleanup for the process-global store. */
export function clearFeatureUpdates(projectPath?: string): void {
  store.clear(projectPath);
}

export type FeatureUpdateApprovalRefusal = {
  ok: false;
  code: "no-proposal" | "structural";
  message: string;
};

/**
 * Write the reviewed update through the Map integrator, against the map
 * revision the proposal was built from. A refused write keeps the run, so the
 * reviewer still sees what was refused; a write that lands releases it.
 */
export async function approveFeatureUpdate(input: {
  cwd: string;
  wikiDir: string;
  authority: CallerAuthority;
  runId: string;
  /** The map revision the reviewer was shown. */
  seenRevision?: string;
  git?: GitPort;
  now?: () => Date;
}): Promise<MapWriteResult | FeatureUpdateApprovalRefusal> {
  const run = store.get(input.cwd);
  if (!run || run.id !== input.runId || run.phase !== "complete" || !run.proposal || !run.baseRevision || !run.reviewedSource) {
    return {
      ok: false,
      code: "no-proposal",
      message: "That Feature update is no longer there. Nothing was written. Start the update again.",
    };
  }
  if (!run.proposal.draft) {
    return {
      ok: false,
      code: "structural",
      message: "The Agent found a structural change, which an update of the Feature's text cannot write.",
    };
  }
  if (input.seenRevision !== undefined && input.seenRevision !== run.baseRevision) {
    const refused: MapWriteResult = {
      ok: false,
      code: "revision-conflict",
      expected: run.baseRevision,
      found: input.seenRevision,
      message: "The Feature map is not the one this update was reviewed against. Nothing was written.",
    };
    return refused;
  }
  const { baseRevision, proposal, reviewedSource } = run;
  return store.decide<MapWriteResult>(input.cwd, input.runId, async () => {
    return integrateFeatureMap({
      cwd: input.cwd,
      wikiDir: input.wikiDir,
      authority: input.authority,
      baseRevision,
      draft: proposal.draft,
      reviewConflict: (planned) => reviewConflict(input, reviewedSource, run.featureId, planned),
      ...(input.git ? { git: input.git } : {}),
      ...(input.now ? { now: input.now } : {}),
    });
  });
}

/** Drop the proposal a run rests on. The map is as it was: nothing had written it. */
export function discardFeatureUpdate(projectPath: string, runId: string): boolean {
  return store.release(projectPath, runId);
}
