/**
 * The checks the app runs on a **Connection** before it is written to
 * `workspace-map.json`: both ends, the rule between them, and every citation
 * of its evidence. A Feature end is looked up in its member's own Feature
 * map now; an External end in the file the write is built on; and each
 * citation is captured against the checkout of the member it names, by the
 * step that captures **Map evidence** (`drift/map-evidence.ts`), so its hash,
 * commit and cleanliness are CodeWiki's and never the caller's.
 *
 * Anything that does not hold is refused by name, every problem at once, and
 * nothing of it is written. A member is found by its **Project id** as the
 * map finds it by default: the first member that has the id. A caller can
 * require every Project id used by the Connection to name one member.
 *
 * The Live endpoint and the CLI read no registry, so they reach one member
 * at most: the project of their own WikiTarget (`reach: "own"`, COD-289).
 * What they can reach is checked as above; a Feature end of another member
 * is written as given and a citation of one is stored uncaptured, and the
 * store marks the whole Connection unverified until a person approves it in
 * the app, which runs these checks with every member in reach.
 */

import { z } from "zod";
import { systemGit, type GitPort } from "@/lib/git";
import { OperationError } from "@/lib/outcome";
import { resolveRepositorySourcePath } from "@/lib/repository-path";
import { captureMapEvidence, readSourceSnapshot, type SourceSnapshotRead } from "@/lib/drift/map-evidence";
import { findFeature, findRetiredFeature } from "@/lib/wiki/feature-map/outline";
import { ProjectIdSchema } from "@/lib/wiki/feature-map/schema";
import { ReferenceAnchorSchema, referenceUnitKey, type ReferenceAnchor } from "@/lib/wiki/page/schema";
import { memoAsync } from "@/lib/util/memo";
import { toPosixPath } from "@/lib/util/path";
import type { MapMember } from "./workspace-map";
import {
  CONNECTION_VERBS,
  ConnectionEndSchema,
  connectionEndsProblem,
  MAX_CONNECTION_EVIDENCE,
  MAX_CONNECTION_NOTE_CHARS,
  type Connection,
  type ConnectionEnd,
  type ConnectionEvidence,
  type External,
} from "./workspace-map-file";

/**
 * A Connection as a writer gives it: ends, verb, note and the citations of
 * its evidence, with nothing captured. Only the shape is held here; each
 * field's rules are checked by {@link checkConnection}, which names what is wrong.
 */
export const ConnectionInputSchema = z.strictObject({
  from: z.unknown(),
  to: z.unknown(),
  verb: z.string(),
  note: z.string().optional(),
  evidence: z.array(z.strictObject({ projectId: z.string(), reference: z.unknown() })).max(MAX_CONNECTION_EVIDENCE * 2),
});

export type ConnectionInput = z.infer<typeof ConnectionInputSchema>;

/** The checked Connection, without the id the store keeps or mints. */
export type CheckedConnection = Omit<Connection, "connectionId">;

export type ConnectionCheckContext = {
  members: readonly MapMember[];
  /** The Externals of the file the write is built on. */
  externals: readonly External[];
  /**
   * `all`: `members` are every member of the Workspace, and one a Project id
   * does not find is refused (the app). `own`: `members` hold at most the
   * writer's own project, and a Project id of any other is left unchecked.
   */
  reach?: "all" | "own";
  requireUniqueProjectIds?: boolean;
  /** When supplied, every citation needs a fingerprint by Project id and exact repository-relative path. */
  expectedFingerprints?: ReadonlyMap<string, ReadonlyMap<string, string>>;
  /** Workspace batch-local readings keyed by source root, shared across Connection checks. */
  sourceReadings?: Map<string, Promise<SourceSnapshotRead>>;
  git?: GitPort;
  now?: Date;
};

/** Why a citation is stored uncaptured: the writer cannot reach the member's checkout. */
export const OUT_OF_REACH_CAPTURE =
  "Written through the Live endpoint or the CLI, which cannot reach this member's checkout; captured when a person approves it in the app.";

const refuse = (problems: string[]): never => {
  throw new OperationError("bad-request", problems.join(" "));
};

/** A path as Map evidence names it: relative to the checkout, `/` separated, no leading `./`. */
function cleanReference(reference: ReferenceAnchor): ReferenceAnchor {
  const path = toPosixPath(reference.path.trim()).replace(/^(\.\/)+/, "");
  // A blank symbol cites no less than the file.
  if (reference.kind === "symbol" && reference.symbol.trim() !== "") return { kind: "symbol", path, symbol: reference.symbol.trim() };
  if (reference.kind === "symbol") return { kind: "file", path };
  return reference.kind === "lines" ? { kind: "lines", path, lines: reference.lines } : { kind: "file", path };
}

/** The member a Project id names, as the map draws it: the first one that has it. */
function memberOf(members: readonly MapMember[], projectId: string): MapMember | null {
  return members.find((member) => member.projectId === projectId) ?? null;
}

function duplicateProjectIdProblem(projectId: string): string {
  return `The Project id ${projectId} is ambiguous: more than one member of this Workspace has it.`;
}

function endProblem(end: ConnectionEnd, context: ConnectionCheckContext, ambiguous: ReadonlySet<string>): string | null {
  const all = (context.reach ?? "all") === "all";
  if (end.kind === "external") {
    const external = context.externals.find((each) => each.key === end.key);
    if (!external) return `No External has the key ${end.key} in this Workspace now.`;
    // A checked Connection never hangs off an External nobody has checked.
    return all && external.unverified
      ? `The External ${external.name} (${end.key}) is not verified yet; approve it first.`
      : null;
  }
  if (ambiguous.has(end.projectId)) return duplicateProjectIdProblem(end.projectId);
  const member = memberOf(context.members, end.projectId);
  if (!member && !all) return null;
  if (!member) return `No member of this Workspace has the Project id ${end.projectId} on this machine now.`;
  if (!member.map) return `${member.name}'s Feature map cannot be read, so its Feature ${end.featureId} cannot be checked: ${member.note ?? ""}`.trim();
  if (findFeature(member.map, end.featureId)) return null;
  const retired = findRetiredFeature(member.map, end.featureId);
  return retired
    ? `${member.name}'s Feature map retired the Feature ${retired.retired.name}; name the Feature that took its place.`
    : `${member.name}'s Feature map does not hold the Feature ${end.featureId} now.`;
}

/**
 * The Connection `input` describes, its ends checked and its evidence
 * captured now; refused with every problem named when anything does not
 * hold. The checked Connection carries no `unverified` mark: these are the
 * checks that mark stands for.
 */
export async function checkConnection(input: ConnectionInput, context: ConnectionCheckContext): Promise<CheckedConnection> {
  const problems: string[] = [];
  const ambiguous = new Set<string>();
  if (context.requireUniqueProjectIds) {
    const ids = new Set<string>();
    for (const { projectId } of context.members) {
      if (projectId === null) continue;
      if (ids.has(projectId)) ambiguous.add(projectId);
      ids.add(projectId);
    }
  }
  const end = (side: "from" | "to") => {
    const parsed = ConnectionEndSchema.safeParse(input[side]);
    if (parsed.success) return parsed.data;
    problems.push(`The ${side === "from" ? "first" : "second"} end is not a Feature or an External: ${parsed.error.issues[0]!.message}.`);
    return null;
  };
  const [from, to] = [end("from"), end("to")];
  const verb = (CONNECTION_VERBS as readonly string[]).includes(input.verb) ? (input.verb as Connection["verb"]) : null;
  if (!verb) problems.push(`The verb is one of ${CONNECTION_VERBS.join(", ")}.`);
  const note = (input.note ?? "").trim();
  if (note.length > MAX_CONNECTION_NOTE_CHARS) problems.push(`The note is longer than ${MAX_CONNECTION_NOTE_CHARS} characters.`);
  if (input.evidence.length > MAX_CONNECTION_EVIDENCE) problems.push(`A Connection cites at most ${MAX_CONNECTION_EVIDENCE} places.`);
  if (from && to) {
    const rule = connectionEndsProblem(from, to);
    if (rule) problems.push(rule);
    else for (const each of [from, to]) {
      const problem = endProblem(each, context, ambiguous);
      if (problem) problems.push(problem);
    }
  }

  // In citation order, a member out of reach as null: it keeps its place, uncaptured.
  const citations: {
    member: MapMember | null;
    projectId: ConnectionEvidence["projectId"];
    reference: ReferenceAnchor;
    expectedFingerprint: string | undefined;
  }[] = [];
  const seen = new Set<string>();
  for (const entry of input.evidence) {
    const parsed = ReferenceAnchorSchema.safeParse(entry.reference);
    const projectId = ProjectIdSchema.safeParse(entry.projectId);
    if (!parsed.success || !projectId.success) {
      problems.push("A citation names a member by its Project id and a path, with a symbol or a line range when it cites less than the file.");
      continue;
    }
    let reference = cleanReference(parsed.data);
    if (reference.path === "") {
      problems.push("A citation names no path.");
      continue;
    }
    if (ambiguous.has(projectId.data)) {
      problems.push(`${referenceUnitKey(reference)}: ${duplicateProjectIdProblem(projectId.data)}`);
      continue;
    }
    const member = memberOf(context.members, projectId.data);
    let expectedFingerprint: string | undefined;
    if (context.expectedFingerprints && member?.cwd) {
      const source = await resolveRepositorySourcePath(member.cwd, reference.path);
      if (!source.ok) {
        problems.push(source.error);
        continue;
      }
      reference = { ...reference, path: source.path };
      expectedFingerprint = context.expectedFingerprints.get(projectId.data)?.get(source.path);
    }
    const unit = referenceUnitKey(reference);
    if (context.expectedFingerprints && expectedFingerprint === undefined) {
      problems.push(`${unit}: no exact source fingerprint was recorded for Project id ${projectId.data}.`);
      continue;
    }
    if (seen.has(`${projectId.data} ${unit}`)) {
      problems.push(`${member?.name ?? projectId.data} ${unit} is cited twice.`);
      continue;
    }
    if (!member && context.reach === "own" && expectedFingerprint === undefined) {
      seen.add(`${projectId.data} ${unit}`);
      citations.push({ member: null, projectId: projectId.data, reference, expectedFingerprint });
      continue;
    }
    if (!member || !member.cwd) {
      problems.push(`${unit}: no member of this Workspace with the Project id ${projectId.data} can be read on this machine now.`);
      continue;
    }
    seen.add(`${projectId.data} ${unit}`);
    citations.push({ member, projectId: projectId.data, reference, expectedFingerprint });
  }
  if (problems.length > 0) refuse(problems);

  // One snapshot per member, so every citation into one checkout names one commit.
  const git = context.git ?? systemGit;
  const now = context.now ?? new Date();
  const readings = context.sourceReadings ?? new Map<string, Promise<SourceSnapshotRead>>();
  const evidence: ConnectionEvidence[] = [];
  for (const { member, projectId, reference, expectedFingerprint } of citations) {
    if (member === null) {
      evidence.push({ projectId, reference, capture: { state: "uncaptured", reason: OUT_OF_REACH_CAPTURE } });
      continue;
    }
    const cwd = member.cwd!;
    const snapshot = await memoAsync(readings, cwd, () => readSourceSnapshot(cwd, git), { evict: (result) => !result.ok });
    if (!snapshot.ok) {
      problems.push(`${member.name}: ${snapshot.message}`);
      continue;
    }
    const captured = await captureMapEvidence(cwd, reference, snapshot.reading, now, {
      expectedFingerprint,
      requireCanonicalPath: expectedFingerprint !== undefined,
    });
    if (captured.ok) evidence.push({ projectId, reference, capture: captured.capture });
    else problems.push(`${member.name}: ${captured.refusal.message}`);
  }
  if (problems.length > 0) refuse(problems);

  return { from: from!, to: to!, verb: verb!, note, evidence };
}
