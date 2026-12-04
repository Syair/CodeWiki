/**
 * The file format of `workspace-map.json`, the file in a **Workspace save
 * location** that holds what crosses members: the Workspace's **External**s
 * today. The members' Features are never copied into it; each member keeps
 * its own `feature-map.json`.
 *
 * The root is an object of sibling lists, so the **Connection**s (COD-288)
 * and the cross-member **Hand-over**s (COD-291) join it as lists of their own
 * beside `externals`, each naming an External by its key. Every entry is an
 * object, so a mark such as `unverified` (COD-289) is one more field.
 *
 * Objects are strict, as in `feature-map.json`: the file is authored truth and
 * not a cache, so a key this version does not know is reported rather than
 * dropped by the next write. A later version that adds a list or a field
 * raises `schemaVersion`, and this one then reports the file as newer and
 * writes nothing to it.
 *
 * Free of Node imports, so a client component can import its rules.
 */

import { z } from "zod";
import { zodIssueLines } from "@/lib/outcome";

/** The `schemaVersion` this build reads and writes. */
export const WORKSPACE_MAP_SCHEMA_VERSION = 1;

/**
 * The revision of a `workspace-map.json`: a name for the exact bytes of the
 * file, as a Feature map's is, derived and stored nowhere. `none` for a save
 * location that holds no file yet, else `sha256:` and 32 hex digits.
 */
export type WorkspaceMapRevision = string;

/** The revision of a save location with no `workspace-map.json`: a first write starts from it. */
export const NO_WORKSPACE_MAP: WorkspaceMapRevision = "none";

/** What kind of system an External is. A reading aid: no rule of the map depends on it. */
export const EXTERNAL_KINDS = ["service", "workflow", "queue", "scheduler", "third-party-api"] as const;
export type ExternalKind = (typeof EXTERNAL_KINDS)[number];

export const EXTERNAL_KIND_LABELS: Record<ExternalKind, string> = {
  service: "Service",
  workflow: "Workflow",
  queue: "Queue",
  scheduler: "Scheduler",
  "third-party-api": "Third-party API",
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

/**
 * A system outside every member that their code works with. It holds no
 * Features and no Map evidence: what it does is read off the Connections to
 * and from it.
 */
export const ExternalSchema = z
  .object({
    /** Stable: a Connection names the External by it, so it is never edited, only removed with the External. */
    key: ExternalKeySchema,
    kind: z.enum(EXTERNAL_KINDS, { error: `The kind is one of ${EXTERNAL_KINDS.join(", ")}` }),
    name: z
      .string()
      .max(MAX_EXTERNAL_NAME_CHARS, `The name is longer than ${MAX_EXTERNAL_NAME_CHARS} characters`)
      .refine((value) => value.trim() !== "", "The name is empty"),
    /** May be empty. */
    note: z.string().max(MAX_EXTERNAL_NOTE_CHARS, `The note is longer than ${MAX_EXTERNAL_NOTE_CHARS} characters`),
  })
  .strict();

export type External = z.infer<typeof ExternalSchema>;

export const WorkspaceMapFileSchema = z
  .object({
    schemaVersion: z.literal(WORKSPACE_MAP_SCHEMA_VERSION),
    /** In the order they were added; a key is unique among them. */
    externals: z.array(ExternalSchema).max(MAX_EXTERNALS),
  })
  .strict()
  .superRefine((file, ctx) => {
    const seen = new Set<string>();
    file.externals.forEach((external, index) => {
      if (seen.has(external.key)) {
        ctx.addIssue({
          code: "custom",
          path: ["externals", index, "key"],
          message: `${external.key} names two Externals`,
        });
      }
      seen.add(external.key);
    });
  });

export type WorkspaceMapFile = z.infer<typeof WorkspaceMapFileSchema>;

/** The file a save location with no `workspace-map.json` stands for: no Externals yet. */
export const EMPTY_WORKSPACE_MAP: WorkspaceMapFile = { schemaVersion: WORKSPACE_MAP_SCHEMA_VERSION, externals: [] };

/**
 * - `ok`: a valid file of this version;
 * - `corrupt`: not a `workspace-map.json` this version reads, one line per thing wrong;
 * - `unsupported-version`: a `schemaVersion` this build does not know, newer as
 *   a rule. Its content is not judged, since another version may shape it differently.
 */
export type WorkspaceMapParse =
  | { status: "ok"; file: WorkspaceMapFile }
  | { status: "corrupt"; problems: string[] }
  | { status: "unsupported-version"; found: number; supported: number };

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
  if (version !== WORKSPACE_MAP_SCHEMA_VERSION) {
    return { status: "unsupported-version", found: version, supported: WORKSPACE_MAP_SCHEMA_VERSION };
  }
  const parsed = WorkspaceMapFileSchema.safeParse(json);
  return parsed.success ? { status: "ok", file: parsed.data } : { status: "corrupt", problems: zodIssueLines(parsed.error) };
}

/** The bytes a write leaves: two-space JSON with a final newline, so a hand edit and a diff read alike. */
export function serializeWorkspaceMap(file: WorkspaceMapFile): string {
  return `${JSON.stringify(file, null, 2)}\n`;
}
