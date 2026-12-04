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
 * map finds it: the first member that has the id, and only while its wiki
 * can be read.
 */

import { z } from "zod";
import { systemGit, type GitPort } from "@/lib/git";
import { OperationError } from "@/lib/outcome";
import { captureMapEvidence, readSourceSnapshot, type SourceSnapshotReading } from "@/lib/drift/map-evidence";
import { findFeature, findRetiredFeature } from "@/lib/wiki/feature-map/outline";
import { ProjectIdSchema } from "@/lib/wiki/feature-map/schema";
import { ReferenceAnchorSchema, referenceUnitKey, type ReferenceAnchor } from "@/lib/wiki/page/schema";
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
  git?: GitPort;
  now?: Date;
};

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

function endProblem(end: ConnectionEnd, context: ConnectionCheckContext): string | null {
  if (end.kind === "external") {
    return context.externals.some((external) => external.key === end.key)
      ? null
      : `No External has the key ${end.key} in this Workspace now.`;
  }
  const member = memberOf(context.members, end.projectId);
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
      const problem = endProblem(each, context);
      if (problem) problems.push(problem);
    }
  }

  const citations: { member: MapMember; projectId: ConnectionEvidence["projectId"]; reference: ReferenceAnchor }[] = [];
  const seen = new Set<string>();
  for (const entry of input.evidence) {
    const parsed = ReferenceAnchorSchema.safeParse(entry.reference);
    const projectId = ProjectIdSchema.safeParse(entry.projectId);
    if (!parsed.success || !projectId.success) {
      problems.push("A citation names a member by its Project id and a path, with a symbol or a line range when it cites less than the file.");
      continue;
    }
    const reference = cleanReference(parsed.data);
    if (reference.path === "") {
      problems.push("A citation names no path.");
      continue;
    }
    const unit = referenceUnitKey(reference);
    const member = memberOf(context.members, projectId.data);
    if (!member || !member.cwd) {
      problems.push(`${unit}: no member of this Workspace with the Project id ${projectId.data} can be read on this machine now.`);
      continue;
    }
    if (seen.has(`${projectId.data} ${unit}`)) {
      problems.push(`${member.name} ${unit} is cited twice.`);
      continue;
    }
    seen.add(`${projectId.data} ${unit}`);
    citations.push({ member, projectId: projectId.data, reference });
  }
  if (problems.length > 0) refuse(problems);

  // One snapshot per member, so every citation into one checkout names one commit.
  const git = context.git ?? systemGit;
  const now = context.now ?? new Date();
  const readings = new Map<string, SourceSnapshotReading>();
  const evidence: ConnectionEvidence[] = [];
  for (const { member, projectId, reference } of citations) {
    const cwd = member.cwd!;
    let reading = readings.get(cwd);
    if (!reading) {
      const snapshot = await readSourceSnapshot(cwd, git);
      if (!snapshot.ok) {
        problems.push(`${member.name}: ${snapshot.message}`);
        continue;
      }
      reading = snapshot.reading;
      readings.set(cwd, reading);
    }
    const captured = await captureMapEvidence(cwd, reference, reading, now);
    if (captured.ok) evidence.push({ projectId, reference, capture: captured.capture });
    else problems.push(`${member.name}: ${captured.refusal.message}`);
  }
  if (problems.length > 0) refuse(problems);

  return { from: from!, to: to!, verb: verb!, note, evidence };
}
