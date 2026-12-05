/**
 * A Workspace's `workspace-map.json` as an Agent reads and edits it, shared
 * by the Live endpoint and the CLI (COD-289): the **External**s and the
 * **Connection**s, at the save location `CODEWIKI_WORKSPACE_DIR` names.
 *
 * A read lists both with the file's revision, each marked when it is still
 * unverified, and names the writer's own **Project id**, which is how its
 * own Features are named at an end. A write names the revision it was built
 * on and changes one entry; CodeWiki mints a Connection's id and marks what
 * it writes `unverified` until a person approves it in the app
 * (`wiki/workspace/workspace-map-agent.ts` says what is checked here).
 *
 * The caller's words are taken in the file's shapes, with two shorthands an
 * Agent writes more easily: an end as `{ "external": key }` or
 * `{ "projectId", "featureId" }`, and a citation as `{ "projectId", "path",
 * "symbol"? , "lines"? }`.
 */

import { z } from "zod";
import { OperationError, zodIssueLines } from "@/lib/outcome";
import { WikiNotGeneratedError, type WikiTarget } from "@/lib/wiki/store/target";
import { ConnectionInputSchema, type ConnectionInput } from "@/lib/wiki/workspace/connection-check";
import {
  agentChangeConnections,
  agentChangeExternals,
  ownMember,
  type AgentConnectionChange,
  type AgentExternalChange,
  type AgentWorkspaceMapWritten,
} from "@/lib/wiki/workspace/workspace-map-agent";
import {
  CONNECTION_VERB_WORDS,
  type Connection,
  type ConnectionEnd,
  type External,
  type WorkspaceMapRevision,
} from "@/lib/wiki/workspace/workspace-map-file";
import { readWorkspaceMapFile, workspaceMapProblem } from "@/lib/wiki/workspace/workspace-map-store";
import { NO_WORKSPACE_MAP } from "@/lib/wiki/workspace/workspace-map-file";
import { referenceDisplayLabel } from "@/lib/wiki/page/schema";
import type { GitPort } from "@/lib/git";

export type WorkspaceMapReadResult =
  | {
      status: "ok";
      /** The save location read, as the variable resolved it. */
      location: string;
      revision: WorkspaceMapRevision;
      /** The writer's own Project id, the one its own Features are named by; null when its wiki has none. */
      ownProjectId: string | null;
      externals: External[];
      connections: Connection[];
      /** How many of each still wait for a person's approval in the app. */
      unverified: { externals: number; connections: number };
    }
  /** The file is there and cannot be used; it is kept as it is. */
  | { status: "unavailable"; location: string; message: string };

/**
 * The writer's own WikiTarget, read only when a Workspace op needs it; null
 * when it has none. A Workspace op never needs one: without it nothing is
 * checked beyond the file's own rules.
 */
export type OwnTarget = () => Promise<WikiTarget | null>;

/** `target` as an {@link OwnTarget}: a wiki that is not generated, or a pair that names none, is no own project. */
export function ownTargetOf(target: () => Promise<WikiTarget>): OwnTarget {
  return () =>
    target().catch((err: unknown) => {
      if (err instanceof WikiNotGeneratedError) return null;
      throw err;
    });
}

async function ownOf(target: OwnTarget) {
  const own = await target();
  return own === null ? null : ownMember(own);
}

export async function workspaceMapOp(location: string, target: OwnTarget): Promise<WorkspaceMapReadResult> {
  const load = await readWorkspaceMapFile(location);
  const problem = workspaceMapProblem(load);
  if (problem !== null) return { status: "unavailable", location, message: problem };
  const own = await ownOf(target);
  const { externals, connections } = load.status === "ok" ? load.file : { externals: [], connections: [] };
  return {
    status: "ok",
    location,
    revision: load.status === "ok" ? load.revision : NO_WORKSPACE_MAP,
    ownProjectId: own?.projectId ?? null,
    externals,
    connections,
    unverified: {
      externals: externals.filter((each) => each.unverified).length,
      connections: connections.filter((each) => each.unverified).length,
    },
  };
}

const text = z.string();

/** One change to the Externals, as an Agent gives it. */
export const ExternalEditSchema = z.discriminatedUnion("op", [
  z.strictObject({ op: z.literal("add"), key: text, kind: text, name: text, note: text.optional() }),
  z.strictObject({ op: z.literal("edit"), key: text, kind: text.optional(), name: text.optional(), note: text.optional() }),
  z.strictObject({ op: z.literal("remove"), key: text }),
]);

/** An end in the file's shape, or one of the two shorthands. */
function normalizeEnd(value: unknown): unknown {
  if (typeof value !== "object" || value === null || "kind" in value) return value;
  const end = value as Record<string, unknown>;
  if (Object.keys(end).length === 1 && typeof end.external === "string") return { kind: "external", key: end.external };
  if ("projectId" in end && "featureId" in end) return { kind: "feature", ...end };
  return value;
}

/** A citation in the file's shape, or the flat shorthand. */
function normalizeCitation(value: unknown): unknown {
  if (typeof value !== "object" || value === null || "reference" in value) return value;
  const { projectId, path, symbol, lines, ...rest } = value as Record<string, unknown>;
  if (Object.keys(rest).length > 0 || path === undefined) return value;
  const reference =
    symbol !== undefined ? { kind: "symbol", path, symbol } : lines !== undefined ? { kind: "lines", path, lines } : { kind: "file", path };
  return { projectId, reference };
}

const ConnectionFieldsShape = {
  from: z.unknown().transform(normalizeEnd),
  to: z.unknown().transform(normalizeEnd),
  verb: text,
  note: text.optional(),
  evidence: z.array(z.unknown().transform(normalizeCitation)),
};

/** One change to the Connections, as an Agent gives it. An edit gives only the fields that change. */
export const ConnectionEditSchema = z.discriminatedUnion("op", [
  z.strictObject({ op: z.literal("add"), ...ConnectionFieldsShape, evidence: ConnectionFieldsShape.evidence.default([]) }),
  z.strictObject({ op: z.literal("edit"), connectionId: text, ...ConnectionFieldsShape }).partial().required({ op: true, connectionId: true }),
  z.strictObject({ op: z.literal("remove"), connectionId: text }),
]);

/** Hold `raw` to `schema`, naming every problem as the caller's. */
function parsed<S extends z.ZodType>(schema: S, raw: unknown, what: string): z.output<S> {
  const result = schema.safeParse(raw);
  if (!result.success) throw new OperationError("bad-request", `Not ${what}: ${zodIssueLines(result.error).join("; ")}`);
  return result.data;
}

/** Fields of a Connection, held to the shape a check reads; the check names what is wrong with each. */
function connectionInput(fields: Record<string, unknown>, partial: boolean): Partial<ConnectionInput> {
  const schema = partial ? ConnectionInputSchema.partial() : ConnectionInputSchema;
  return parsed(schema, fields, "a Connection");
}

export async function editWorkspaceExternalOp(
  location: string,
  baseRevision: string,
  raw: unknown,
): Promise<AgentWorkspaceMapWritten> {
  const change: AgentExternalChange = parsed(ExternalEditSchema, raw, "a change to an External");
  return agentChangeExternals(location, baseRevision, change);
}

export async function editWorkspaceConnectionOp(
  location: string,
  baseRevision: string,
  raw: unknown,
  target: OwnTarget,
  deps: { git?: GitPort; now?: Date } = {},
): Promise<AgentWorkspaceMapWritten> {
  const edit = parsed(ConnectionEditSchema, raw, "a change to a Connection");
  let change: AgentConnectionChange;
  if (edit.op === "remove") change = edit;
  else {
    const { op, ...fields } = edit;
    if (op === "add") change = { op, connection: connectionInput(fields, false) as ConnectionInput };
    else {
      const { connectionId, ...given } = fields as typeof fields & { connectionId: string };
      if (Object.values(given).every((value) => value === undefined)) {
        throw new OperationError("bad-request", "An edit of a Connection gives at least one of from, to, verb, note and evidence.");
      }
      change = { op, connectionId, connection: connectionInput(given, true) };
    }
  }
  return agentChangeConnections(location, baseRevision, change, { own: await ownOf(target), ...deps });
}

function endWords(end: ConnectionEnd, externals: readonly External[]): string {
  if (end.kind === "external") return externals.find((each) => each.key === end.key)?.name ?? `External ${end.key}`;
  return `Feature ${end.featureId} of project ${end.projectId}`;
}

/** A Connection as one line: its id, its sentence, its mark. */
export function connectionLine(connection: Connection, externals: readonly External[]): string {
  const sentence = `${endWords(connection.from, externals)} ${CONNECTION_VERB_WORDS[connection.verb]} ${endWords(connection.to, externals)}`;
  return `${connection.connectionId}  ${sentence}${connection.unverified ? "  (unverified)" : ""}`;
}

/** The read as lines of text, for the Live endpoint's summary and the CLI. */
export function workspaceMapLines(result: Extract<WorkspaceMapReadResult, { status: "ok" }>): string[] {
  const { externals, connections } = result;
  return [
    `Workspace map at ${result.location}, revision ${result.revision}`,
    `This project's Project id: ${result.ownProjectId ?? "none (its wiki has no Project id)"}`,
    `${externals.length} External${externals.length === 1 ? "" : "s"}${externals.length > 0 ? ":" : "."}`,
    ...externals.map(
      (each) => `  ${each.key}  ${each.name} (${each.kind})${each.unverified ? "  (unverified)" : ""}${each.note ? ` — ${each.note}` : ""}`,
    ),
    `${connections.length} Connection${connections.length === 1 ? "" : "s"}${connections.length > 0 ? ":" : "."}`,
    ...connections.flatMap((each) => [
      `  ${connectionLine(each, externals)}`,
      ...(each.note ? [`      ${each.note}`] : []),
      ...each.evidence.map(
        ({ projectId, reference, capture }) =>
          `      cites ${referenceDisplayLabel(reference)} of project ${projectId}${capture.state === "captured" ? "" : " (uncaptured)"}`,
      ),
    ]),
  ];
}

/** What a write did, in one line. */
export function writtenLine(result: AgentWorkspaceMapWritten, op: "add" | "edit" | "remove", what: string): string {
  const count = result.removedConnections?.length ?? 0;
  const removed = count > 0 ? ` ${count} Connection${count === 1 ? " was" : "s were"} removed with it.` : "";
  const marked = op === "remove" ? "" : " It is marked unverified until a person approves it in the app.";
  return `${what} ${op === "add" ? "added" : op === "edit" ? "edited" : "removed"}.${marked}${removed} The map is at revision ${result.revision}.`;
}
