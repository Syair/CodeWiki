import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  editWorkspaceConnectionOp,
  editWorkspaceExternalOp,
  ownTargetOf,
  workspaceMapLines,
  workspaceMapOp,
  writtenLine,
} from "@/lib/wiki/operations/workspace-map-ops";
import { resolveAgentWikiTarget } from "@/lib/wiki/store/target";
import { resolveAgentWorkspaceDir } from "@/lib/wiki/workspace/workspace-map-agent";
import { CONNECTION_VERBS, EXTERNAL_KINDS } from "@/lib/wiki/workspace/workspace-map-file";
import { addTool, errorResult, guard, text } from "@/lib/mcp/tool-registration";

/**
 * The Workspace map on the Live endpoint (COD-289): the **External**s and
 * **Connection**s of the Workspace whose save location
 * `CODEWIKI_WORKSPACE_DIR` names. The tools are listed whether or not it is
 * set, so the surface does not depend on configuration; with it unset each
 * one says the Workspace is not configured, and nothing else changes.
 */

const WHEN =
  "Record a link between this project and another member or an outside system that the code does not spell out: a " +
  "webhook, a queue, a cron job, a workflow in another system (n8n, GitHub Actions). A user's next step from one " +
  "Feature to another is a hand-over in the Feature map, not this.";

const cwdField = z.string().optional();

export function registerWorkspaceMapReadTool(server: McpServer): void {
  addTool(server, "get_workspace_map",
    {
      title: "Read the Workspace map",
      description:
        "The Externals and Connections of the Workspace whose save location CODEWIKI_WORKSPACE_DIR names: what " +
        "crosses its members. Returns the file's revision (pass it to edit_workspace_external and " +
        "edit_workspace_connection), this project's own Project id (how its Features are named at a Connection's " +
        "end), every External by key, kind, name and note, and every Connection by id, ends, verb, note and " +
        "evidence. An entry marked `unverified` was written by an Agent and waits for a person's approval in the " +
        "app. Errors when no Workspace is configured.",
      inputSchema: { cwd: cwdField },
      outputSchema: {
        status: z.enum(["ok"]),
        location: z.string(),
        revision: z.string(),
        ownProjectId: z.string().nullable(),
        externals: z.array(z.unknown()),
        connections: z.array(z.unknown()),
        unverified: z.object({ externals: z.number(), connections: z.number() }),
      },
    },
    async ({ cwd }) =>
      guard(async () => {
        const result = await workspaceMapOp(await resolveAgentWorkspaceDir(), ownTargetOf(() => resolveAgentWikiTarget(cwd)));
        if (result.status !== "ok") return errorResult(result.message);
        return { content: text(workspaceMapLines(result).join("\n")), structuredContent: result };
      }),
  );
}

export function registerWorkspaceMapWriteTools(server: McpServer): void {
  addTool(server, "edit_workspace_external",
    {
      title: "Add, edit or remove an External of the Workspace",
      description:
        `${WHEN} An External is a system outside every member: a service, a workflow, a queue, a scheduler, a ` +
        "third-party API or a database. `op: add` gives `key` (stable, lowercase letters, digits and . _ : / @ -, such as " +
        "n8n:order-sync), `kind`, `name` and optionally `note` (what the system does that the code does not say). " +
        "`op: edit` names the External by `key` and gives only the fields that change; the key is never edited. " +
        "`op: remove` removes it with every Connection to and from it, only while it and those Connections are " +
        "still unverified: what a person approved, a person removes in the app. Read get_workspace_map first and pass its " +
        "`revision` as `baseRevision`: a write built on an older revision is refused. What you add or edit is " +
        "marked unverified until a person approves it in the app.",
      inputSchema: {
        baseRevision: z.string().min(1),
        op: z.enum(["add", "edit", "remove"]),
        key: z.string().min(1),
        kind: z.enum(EXTERNAL_KINDS).optional(),
        name: z.string().optional(),
        note: z.string().optional(),
      },
      outputSchema: {
        status: z.enum(["written"]),
        revision: z.string(),
        key: z.string(),
        removedConnections: z.array(z.string()).optional(),
      },
    },
    async ({ baseRevision, ...change }) =>
      guard(async () => {
        const result = await editWorkspaceExternalOp(await resolveAgentWorkspaceDir(), baseRevision, defined(change));
        return {
          content: text(writtenLine(result, change.op, `The External ${change.key} was`)),
          structuredContent: {
            status: "written" as const,
            revision: result.revision,
            key: change.key,
            ...(result.removedConnections && { removedConnections: result.removedConnections }),
          },
        };
      }),
  );

  addTool(server, "edit_workspace_connection",
    {
      title: "Add, edit or remove a Connection of the Workspace",
      description:
        `${WHEN} A Connection is a directed link the system makes, from a Feature or an External to a Feature or ` +
        "an External, with an External at one end or Features of two different members. An end is " +
        '`{ "external": "<key>" }` or `{ "projectId": "<Project id>", "featureId": "<Feature id>" }` ' +
        "(get_workspace_map gives this project's Project id; get_feature_map its Feature ids). `verb` is " +
        `${CONNECTION_VERBS.join(", ")}. \`note\` says what happens that the code does not spell out. \`evidence\` ` +
        'cites code: `{ "projectId", "path", "symbol" }` or `{ "projectId", "path", "lines": [start, end] }`; ' +
        "a citation of this project's code is captured against its checkout and refused if it does not resolve, " +
        "one of another member's is stored uncaptured. Evidence may be empty for a link with no code to cite. " +
        "`op: add` gives from, to and verb, and CodeWiki mints the Connection's id; `op: edit` names it by " +
        "`connectionId` and gives only the fields that change; `op: remove` removes it while it is still " +
        "unverified (a person removes an approved one in the app). Editing an approved one marks it unverified " +
        "again for a person to review. Pass get_workspace_map's " +
        "`revision` as `baseRevision`. What you add or edit is marked unverified until a person approves it in the app.",
      inputSchema: {
        baseRevision: z.string().min(1),
        op: z.enum(["add", "edit", "remove"]),
        connectionId: z.string().min(1).optional(),
        from: z.record(z.string(), z.unknown()).optional(),
        to: z.record(z.string(), z.unknown()).optional(),
        verb: z.enum(CONNECTION_VERBS).optional(),
        note: z.string().optional(),
        evidence: z.array(z.record(z.string(), z.unknown())).optional(),
        cwd: cwdField,
      },
      outputSchema: {
        status: z.enum(["written"]),
        revision: z.string(),
        connectionId: z.string(),
      },
    },
    async ({ baseRevision, cwd, ...change }) =>
      guard(async () => {
        const result = await editWorkspaceConnectionOp(
          await resolveAgentWorkspaceDir(),
          baseRevision,
          defined(change),
          ownTargetOf(() => resolveAgentWikiTarget(cwd)),
        );
        return {
          content: text(writtenLine(result, change.op, `The Connection ${result.connectionId} was`)),
          structuredContent: { status: "written" as const, revision: result.revision, connectionId: result.connectionId! },
        };
      }),
  );
}

/** The fields the caller gave, so the op's schema sees an absent field as absent. */
function defined(fields: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined));
}
