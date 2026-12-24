/**
 * The file format of `workspace-map.json`, the file in a **Workspace save
 * location** that holds what crosses members: the Workspace's **External**s,
 * the **Connection**s between Features and Externals, and the **Hand-over**s
 * from one member's Feature to another member's (COD-291). The members'
 * Features are never copied into it; each member keeps its own
 * `feature-map.json`, and a Connection or a Hand-over names a Feature by its
 * member's Project id and its Feature id.
 *
 * The root is an object of sibling lists. Every entry is an object, so a
 * mark such as `unverified` (COD-289) is one more field.
 *
 * Objects are strict, as in `feature-map.json`: the file is authored truth and
 * not a cache, so a key this version does not know is reported rather than
 * dropped by the next write. A later version that adds a list or a field
 * raises `schemaVersion`, and this one then reports the file as newer and
 * writes nothing to it. An older version is read as this one would hold it,
 * and the first write rewrites it in this version.
 *
 * Free of Node imports, so a client component can import its rules.
 */

import { z } from "zod";
import { zodIssueLines } from "@/lib/outcome";
import { FeatureIdSchema, MapEvidenceCaptureSchema, ProjectIdSchema } from "@/lib/wiki/feature-map/schema";
import { hasMintedIdFormat, type MintedId } from "@/lib/wiki/page/id-format";
import { ReferenceAnchorSchema } from "@/lib/wiki/page/schema";

/**
 * The `schemaVersion` this build writes. Version 2 adds the Connections
 * (COD-288): a version 1 file holds none, and is read as holding none.
 * Version 3 lets an External carry the `unverified` mark (COD-289): no
 * External of an older file has it, so each is read as checked. Version 4
 * adds the cross-member Hand-overs (COD-291): an older file holds none,
 * since they were stored in the members' own maps until then. Version 5
 * adds the `database` kind of External: an older file holds none, and a
 * build that does not know the kind reads the file as newer and writes
 * nothing to it, rather than reporting it corrupt.
 */
export const WORKSPACE_MAP_SCHEMA_VERSION = 5;

/**
 * The revision of a `workspace-map.json`: a name for the exact bytes of the
 * file, as a Feature map's is, derived and stored nowhere. `none` for a save
 * location that holds no file yet, else `sha256:` and 32 hex digits.
 */
export type WorkspaceMapRevision = string;

/** The revision of a save location with no `workspace-map.json`: a first write starts from it. */
export const NO_WORKSPACE_MAP: WorkspaceMapRevision = "none";

/** What kind of system an External is. A reading aid: no rule of the map depends on it. */
export const EXTERNAL_KINDS = ["service", "workflow", "queue", "scheduler", "third-party-api", "database"] as const;
export type ExternalKind = (typeof EXTERNAL_KINDS)[number];

export const EXTERNAL_KIND_LABELS: Record<ExternalKind, string> = {
  service: "Service",
  workflow: "Workflow",
  queue: "Queue",
  scheduler: "Scheduler",
  "third-party-api": "Third-party API",
  database: "Database",
};

/** Longest key: it is an identifier a Connection names, not a description. */
export const MAX_EXTERNAL_KEY_CHARS = 80;
/** Longest name: it is a box's label. */
export const MAX_EXTERNAL_NAME_CHARS = 80;
/** Longest note: what a person knows of the system that the code does not say. */
export const MAX_EXTERNAL_NOTE_CHARS = 1000;
/** Most Externals one Workspace holds, so the map stays one that can be laid out and read. */
export const MAX_EXTERNALS = 100;

/**
 * A key is 1 to 80 characters of lowercase letters, digits and `. _ : / @ -`,
 * starting with a letter or a digit: `n8n:order-sync`, `github-actions:deploy.yml`,
 * `stripe`. Lowercase only, so two spellings of one system cannot pass for two
 * Externals; no whitespace, so a key reads the same in a URL, a file and a
 * sentence.
 */
const KEY_PATTERN = /^[a-z0-9][a-z0-9._:/@-]*$/;

export const EXTERNAL_KEY_RULE =
  "A key is 1 to 80 characters of lowercase letters, digits and . _ : / @ -, starting with a letter or a digit, such as n8n:order-sync.";

export const ExternalKeySchema = z
  .string()
  .min(1, "The key is empty")
  .max(MAX_EXTERNAL_KEY_CHARS, `The key is longer than ${MAX_EXTERNAL_KEY_CHARS} characters`)
  .regex(KEY_PATTERN, EXTERNAL_KEY_RULE);

const externalShape = {
  /** Stable: a Connection names the External by it, so it is never edited, only removed with the External. */
  key: ExternalKeySchema,
  kind: z.enum(EXTERNAL_KINDS, { error: `The kind is one of ${EXTERNAL_KINDS.join(", ")}` }),
  name: z
    .string()
    .max(MAX_EXTERNAL_NAME_CHARS, `The name is longer than ${MAX_EXTERNAL_NAME_CHARS} characters`)
    .refine((value) => value.trim() !== "", "The name is empty"),
  /** May be empty. */
  note: z.string().max(MAX_EXTERNAL_NOTE_CHARS, `The note is longer than ${MAX_EXTERNAL_NOTE_CHARS} characters`),
};

/**
 * The mark of an entry written by a writer that cannot check it (the Live
 * endpoint or the CLI, COD-289). A person's approval in the app runs the
 * app's checks and drops it, and so does any write of the entry in the app;
 * absent rather than false, so a checked entry carries no mark.
 */
const unverifiedMark = z.literal(true).optional();

/**
 * A system outside every member that their code works with. It holds no
 * Features and no Map evidence: what it does is read off the Connections to
 * and from it.
 */
export const ExternalSchema = z.strictObject({ ...externalShape, unverified: unverifiedMark });

/** The kinds an External of a version 1 to 4 file has: `database` came with version 5. */
const KINDS_BEFORE_V5 = EXTERNAL_KINDS.filter((kind) => kind !== "database") as [ExternalKind, ...ExternalKind[]];
const kindBeforeV5 = z.enum(KINDS_BEFORE_V5, { error: `The kind is one of ${KINDS_BEFORE_V5.join(", ")}` });

/** An External as versions 3 and 4 hold it. */
const ExternalV4Schema = z.strictObject({ ...externalShape, kind: kindBeforeV5, unverified: unverifiedMark });

/** An External as versions 1 and 2 hold it: no mark, so each is read as checked. */
const ExternalV2Schema = z.strictObject({ ...externalShape, kind: kindBeforeV5 });

export type External = z.infer<typeof ExternalSchema>;

/** What a Connection says happens, in the file's spelling. */
export const CONNECTION_VERBS = ["triggers", "calls", "publishes-to", "consumes-from"] as const;
export type ConnectionVerb = (typeof CONNECTION_VERBS)[number];

/** A verb as a sentence says it: "<from> publishes to <to>". */
export const CONNECTION_VERB_WORDS: Record<ConnectionVerb, string> = {
  triggers: "triggers",
  calls: "calls",
  "publishes-to": "publishes to",
  "consumes-from": "consumes from",
};

/** Longest note: what the writer knows of the link that the code does not spell out. */
export const MAX_CONNECTION_NOTE_CHARS = 1000;
/** Most citations one Connection holds: evidence of the link, not a listing of every file it touches. */
export const MAX_CONNECTION_EVIDENCE = 20;
/** Most Connections one Workspace holds, so the map stays one that can be laid out and read. */
export const MAX_CONNECTIONS = 500;

/** The id CodeWiki mints for a Connection, so an edit, a review or a drift check can name it. */
export type ConnectionId = MintedId<"connection">;

export const ConnectionIdSchema = z.string().transform((value, ctx): ConnectionId => {
  if (hasMintedIdFormat(value)) return value as ConnectionId;
  ctx.addIssue({
    code: "custom",
    message: `${JSON.stringify(value)} is not a Connection id: expected the 26-character id CodeWiki mints`,
  });
  return z.NEVER;
});

/**
 * One end of a Connection: a Feature of a member, by the member's Project id
 * and the Feature's id, both stable; or an External, by its key.
 */
export const ConnectionEndSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("feature"), projectId: ProjectIdSchema, featureId: FeatureIdSchema }),
  z.strictObject({ kind: z.literal("external"), key: ExternalKeySchema }),
]);

export type ConnectionEnd = z.infer<typeof ConnectionEndSchema>;

/**
 * One citation of a Connection: a **Reference** into the code of the member
 * `projectId` names, with the capture Map evidence takes
 * (`drift/map-evidence.ts`) against that member's checkout, so it can be
 * checked for Drift there (COD-290). The app writes only captured evidence;
 * an entry is `uncaptured` only when a writer that cannot reach the checkout
 * wrote it, and claims nothing then.
 */
export const ConnectionEvidenceSchema = z.strictObject({
  projectId: ProjectIdSchema,
  reference: ReferenceAnchorSchema,
  capture: MapEvidenceCaptureSchema,
});

export type ConnectionEvidence = z.infer<typeof ConnectionEvidenceSchema>;

/**
 * A directed link the system makes, from `from` to `to`. Its evidence may be
 * empty: a webhook a third-party system calls, or a cron job kept in another
 * system's settings, can have no code to cite, and its note is then all
 * there is to say.
 */
export const ConnectionSchema = z.strictObject({
  connectionId: ConnectionIdSchema,
  from: ConnectionEndSchema,
  to: ConnectionEndSchema,
  verb: z.enum(CONNECTION_VERBS, { error: `The verb is one of ${CONNECTION_VERBS.join(", ")}` }),
  /** May be empty. */
  note: z.string().max(MAX_CONNECTION_NOTE_CHARS, `The note is longer than ${MAX_CONNECTION_NOTE_CHARS} characters`),
  evidence: z.array(ConnectionEvidenceSchema).max(MAX_CONNECTION_EVIDENCE),
  /** Its ends and evidence are unchecked: see {@link unverifiedMark}. */
  unverified: unverifiedMark,
});

export type Connection = z.infer<typeof ConnectionSchema>;

/** Whether two ends name the same Feature or the same External. */
export function sameEnd(a: ConnectionEnd, b: ConnectionEnd): boolean {
  if (a.kind === "external" || b.kind === "external") {
    return a.kind === "external" && b.kind === "external" && a.key === b.key;
  }
  return a.projectId === b.projectId && a.featureId === b.featureId;
}

/**
 * What the rule of a Connection's ends refuses, in the reader's words; null
 * when it allows them. At least one end is an External, or the two Features
 * belong to different members: two Features of one member are joined in
 * that member's own map, and a Connection never stands in for that.
 */
export function connectionEndsProblem(from: ConnectionEnd, to: ConnectionEnd): string | null {
  if (sameEnd(from, to)) return "Both ends name the same thing; a Connection joins two.";
  if (from.kind === "feature" && to.kind === "feature" && from.projectId === to.projectId) {
    return "Both ends are Features of one member. A Connection has an External at one end, or joins Features of two members.";
  }
  return null;
}

/** Most cross-member Hand-overs one Workspace holds, so the map stays one that can be laid out and read. */
export const MAX_HAND_OVERS = 1000;

/** One end of a cross-member Hand-over: a Feature, by its member's Project id and its Feature id, both stable. */
export const HandOverEndSchema = z.strictObject({ projectId: ProjectIdSchema, featureId: FeatureIdSchema });

export type HandOverEnd = z.infer<typeof HandOverEndSchema>;

/**
 * A **Hand-over** from a Feature of one member to a Feature of another: the
 * user who finishes `from` goes on with `to`. One inside one member is
 * stored in that member's own Feature map and never here. `unverified` is
 * the mark a Hand-over carries in a member's map too: written by a writer
 * that could not look the target up (the Live endpoint, the CLI, or the app
 * when the target's project is not registered here).
 */
export const CrossMemberHandOverSchema = z.strictObject({
  from: HandOverEndSchema,
  to: HandOverEndSchema,
  unverified: unverifiedMark,
});

export type CrossMemberHandOver = z.infer<typeof CrossMemberHandOverSchema>;

/** The one name of a cross-member Hand-over: its two ends. Two entries with one key are one Hand-over. */
export function handOverKey(handOver: { from: HandOverEnd; to: HandOverEnd }): string {
  return `${handOver.from.projectId} ${handOver.from.featureId} > ${handOver.to.projectId} ${handOver.to.featureId}`;
}

const WorkspaceMapFileV1Schema = z
  .object({ schemaVersion: z.literal(1), externals: z.array(ExternalV2Schema).max(MAX_EXTERNALS) })
  .strict();

const WorkspaceMapFileV2Schema = z
  .object({
    schemaVersion: z.literal(2),
    externals: z.array(ExternalV2Schema).max(MAX_EXTERNALS),
    connections: z.array(ConnectionSchema).max(MAX_CONNECTIONS),
  })
  .strict();

const WorkspaceMapFileV3Schema = z
  .object({
    schemaVersion: z.literal(3),
    externals: z.array(ExternalV4Schema).max(MAX_EXTERNALS),
    connections: z.array(ConnectionSchema).max(MAX_CONNECTIONS),
  })
  .strict();

const WorkspaceMapFileV4Schema = z
  .object({
    schemaVersion: z.literal(4),
    externals: z.array(ExternalV4Schema).max(MAX_EXTERNALS),
    connections: z.array(ConnectionSchema).max(MAX_CONNECTIONS),
    handOvers: z.array(CrossMemberHandOverSchema).max(MAX_HAND_OVERS),
  })
  .strict();

export const WorkspaceMapFileSchema = z
  .object({
    schemaVersion: z.literal(WORKSPACE_MAP_SCHEMA_VERSION),
    /** In the order they were added; a key is unique among them. */
    externals: z.array(ExternalSchema).max(MAX_EXTERNALS),
    /** In the order they were added; an id is unique among them. */
    connections: z.array(ConnectionSchema).max(MAX_CONNECTIONS),
    /** In the order they were added; a pair of ends is unique among them. */
    handOvers: z.array(CrossMemberHandOverSchema).max(MAX_HAND_OVERS),
  })
  .strict()
  .superRefine((file, ctx) => {
    const keys = new Set<string>();
    file.externals.forEach((external, index) => {
      if (keys.has(external.key)) {
        ctx.addIssue({
          code: "custom",
          path: ["externals", index, "key"],
          message: `${external.key} names two Externals`,
        });
      }
      keys.add(external.key);
    });
    const ids = new Set<string>();
    file.connections.forEach((connection, index) => {
      const at = ["connections", index];
      if (ids.has(connection.connectionId)) {
        ctx.addIssue({
          code: "custom",
          path: [...at, "connectionId"],
          message: `${connection.connectionId} names two Connections`,
        });
      }
      ids.add(connection.connectionId);
      for (const side of ["from", "to"] as const) {
        const end = connection[side];
        // An arrow to nothing: removing an External takes the Connections to it along.
        if (end.kind === "external" && !keys.has(end.key)) {
          ctx.addIssue({ code: "custom", path: [...at, side, "key"], message: `no External has the key ${end.key}` });
        }
      }
      const problem = connectionEndsProblem(connection.from, connection.to);
      if (problem) ctx.addIssue({ code: "custom", path: at, message: problem });
    });
    const handOvers = new Set<string>();
    file.handOvers.forEach((handOver, index) => {
      const at = ["handOvers", index];
      // One inside a member belongs in that member's own Feature map.
      if (handOver.from.projectId === handOver.to.projectId) {
        ctx.addIssue({ code: "custom", path: at, message: "Both ends are Features of one member; that Hand-over is stored in the member's own Feature map." });
      }
      const key = handOverKey(handOver);
      if (handOvers.has(key)) ctx.addIssue({ code: "custom", path: at, message: "This Hand-over is listed twice" });
      handOvers.add(key);
    });
  });

export type WorkspaceMapFile = z.infer<typeof WorkspaceMapFileSchema>;

/** The file a save location with no `workspace-map.json` stands for: nothing crosses members yet. */
export const EMPTY_WORKSPACE_MAP: WorkspaceMapFile = {
  schemaVersion: WORKSPACE_MAP_SCHEMA_VERSION,
  externals: [],
  connections: [],
  handOvers: [],
};

/**
 * - `ok`: a valid file of this version, or of an older one read as this version holds it;
 * - `corrupt`: not a `workspace-map.json` this version reads, one line per thing wrong;
 * - `unsupported-version`: a `schemaVersion` this build does not know, newer as
 *   a rule. Its content is not judged, since another version may shape it differently.
 */
export type WorkspaceMapParse =
  | { status: "ok"; file: WorkspaceMapFile }
  | { status: "corrupt"; problems: string[] }
  | { status: "unsupported-version"; found: number; supported: number };

function current(json: unknown): WorkspaceMapParse {
  const parsed = WorkspaceMapFileSchema.safeParse(json);
  return parsed.success ? { status: "ok", file: parsed.data } : { status: "corrupt", problems: zodIssueLines(parsed.error) };
}

/** The text of a `workspace-map.json`, or what is wrong with it. */
export function parseWorkspaceMap(source: string): WorkspaceMapParse {
  let json: unknown;
  try {
    // A byte-order mark is what some editors prepend on save; it is not content.
    json = JSON.parse(source.replace(/^﻿/, ""));
  } catch (err) {
    return { status: "corrupt", problems: [`not valid JSON: ${(err as Error).message}`] };
  }
  if (typeof json !== "object" || json === null || Array.isArray(json)) {
    return { status: "corrupt", problems: ["<root>: expected a JSON object"] };
  }
  // Before the schema: a file of another version need not fit this one's shape.
  const version: unknown = (json as { schemaVersion?: unknown }).schemaVersion;
  if (typeof version !== "number" || !Number.isInteger(version) || version < 1) {
    const found = version === undefined ? "none" : JSON.stringify(version);
    return { status: "corrupt", problems: [`schemaVersion: expected a positive integer, found ${found}`] };
  }
  // An older file is held to this version's rules as well, so the file its first write leaves is one this version reads.
  if (version === 1) {
    const parsed = WorkspaceMapFileV1Schema.safeParse(json);
    if (!parsed.success) return { status: "corrupt", problems: zodIssueLines(parsed.error) };
    return current({ ...parsed.data, schemaVersion: WORKSPACE_MAP_SCHEMA_VERSION, connections: [], handOvers: [] });
  }
  if (version === 2 || version === 3) {
    const parsed = (version === 2 ? WorkspaceMapFileV2Schema : WorkspaceMapFileV3Schema).safeParse(json);
    if (!parsed.success) return { status: "corrupt", problems: zodIssueLines(parsed.error) };
    return current({ ...parsed.data, schemaVersion: WORKSPACE_MAP_SCHEMA_VERSION, handOvers: [] });
  }
  if (version === 4) {
    const parsed = WorkspaceMapFileV4Schema.safeParse(json);
    if (!parsed.success) return { status: "corrupt", problems: zodIssueLines(parsed.error) };
    return current({ ...parsed.data, schemaVersion: WORKSPACE_MAP_SCHEMA_VERSION });
  }
  if (version !== WORKSPACE_MAP_SCHEMA_VERSION) {
    return { status: "unsupported-version", found: version, supported: WORKSPACE_MAP_SCHEMA_VERSION };
  }
  return current(json);
}

/** The bytes a write leaves: two-space JSON with a final newline, so a hand edit and a diff read alike. */
export function serializeWorkspaceMap(file: WorkspaceMapFile): string {
  return `${JSON.stringify(file, null, 2)}\n`;
}
